const firebaseKey = 'AIzaSyD2yS9FKTWh7bbA3B4uyshg5I_HVAGg0R4';
const project = 'pedidos-pro-a641a';
const documentRoot = 'projects/' + project + '/databases/(default)/documents';
const documents = 'https://firestore.googleapis.com/v1/' + documentRoot;
const timeout = () => AbortSignal.timeout(8000);

export async function firebaseUser(request) {
  const token = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) return null;
  const response = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + firebaseKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
    signal: timeout()
  });
  if (response.status === 400 || response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error('Firebase Auth indisponível');
  const { users } = await response.json();
  return users?.length === 1 && !users[0].disabled ? users[0] : null;
}

const googleSessions = new Map();
function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function googleToken(env, scope = 'https://www.googleapis.com/auth/datastore') {
  const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT || '{}');
  if (account.project_id !== project || !account.client_email || !account.private_key) {
    throw new Error('Credencial do Firestore indisponível');
  }
  const sessionKey = account.client_email + ':' + scope;
  const googleSession = googleSessions.get(sessionKey);
  if (googleSession?.until > Date.now()) return googleSession.token;
  const encoder = new TextEncoder();
  const encode = value => base64url(encoder.encode(JSON.stringify(value)));
  const now = Math.floor(Date.now() / 1000);
  const endpoint = 'https://oauth2.googleapis.com/token';
  const claims = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: account.client_email,
    scope,
    aud: endpoint,
    iat: now,
    exp: now + 3600
  });
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(claims));
  const response = await fetch(endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: claims + '.' + base64url(new Uint8Array(signature))
    }),
    signal: timeout()
  });
  if (!response.ok) throw new Error('Autorização do Firestore indisponível');
  const { access_token, expires_in } = await response.json();
  googleSessions.set(sessionKey, { token: access_token, until: Date.now() + (expires_in - 60) * 1000 });
  return access_token;
}

export async function firestore(env, path, { method = 'GET', query, fields } = {}) {
  const response = await fetch(documents + '/' + path + (query ? '?' + query : ''), {
    method,
    headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: fields ? JSON.stringify({ fields }) : undefined,
    signal: timeout()
  });
  if (response.status === 404 && method === 'GET') return null;
  if (method === 'PATCH' && [400, 409, 412].includes(response.status)) {
    const error = await response.json();
    if (['FAILED_PRECONDITION', 'ALREADY_EXISTS', 'ABORTED'].includes(error.error?.status)) return false;
  }
  if (!response.ok) throw new Error('Firestore indisponível (' + response.status + ')');
  return response.json();
}


export async function shopsOwnedBy(env, uid) {
  const response = await fetch(documents + ':runQuery', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'shops' }],
      where: { fieldFilter: { field: { fieldPath: 'ownerUid' }, op: 'EQUAL', value: { stringValue: uid } } },
      limit: 2
    } }),
    signal: timeout()
  });
  if (!response.ok) throw new Error('Consulta do vínculo no Firestore indisponível');
  const results = await response.json();
  return results.flatMap(result => result.document ? [result.document] : []);
}

export async function firebaseAdmin(env, action, data) {
  const endpoint = 'https://identitytoolkit.googleapis.com/v1/projects/' + project + '/accounts';
  const response = await fetch(action === 'signUp' ? endpoint : endpoint + ':' + action, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + await googleToken(env, 'https://www.googleapis.com/auth/cloud-platform'),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(data),
    signal: timeout()
  });
  const result = await response.json();
  if (response.ok) return result;
  if (response.status === 400 || response.status === 409) {
    return { error: result.error?.message || 'INVALID_REQUEST' };
  }
  throw new Error('Administração do Firebase Auth indisponível');
}

export async function resetOwnerPassword(email) {
  const response = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=' + firebaseKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestType: 'PASSWORD_RESET', email }),
    signal: timeout()
  });
  if (!response.ok) throw new Error('Envio de redefinição indisponível');
}

export async function createShopDocuments(env, slug, uid, settings) {
  const empty = { arrayValue: { values: [] } };
  const writes = [
    {
      update: { name: documentRoot + '/shops/' + slug, fields: {
        ownerUid: { stringValue: uid }, settings: { mapValue: { fields: settings } },
        products: empty, toppings: empty, coupons: { mapValue: { fields: {} } }
      } },
      currentDocument: { exists: false }
    },
    {
      update: { name: documentRoot + '/owners/' + uid, fields: { slug: { stringValue: slug }, ledger: empty, couriers: empty } },
      currentDocument: { exists: false }
    }
  ];
  const response = await fetch(documents + ':commit', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
    signal: timeout()
  });
  if (!response.ok) throw new Error('Criação da loja no Firestore indisponível');
}
