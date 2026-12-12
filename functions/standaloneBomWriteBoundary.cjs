function guardBomCallableWrite({ db, ErrorType, handler, readOperations = [] }) {
  return async function guardedBomWrite(request) {
    if (!request.auth?.uid) {
      throw new ErrorType('unauthenticated', 'Sign in to change BOM records.');
    }
    if (request.auth.token?.bomPulseSession !== true && !readOperations.includes(request.data?.operation)) {
      const control = await db.doc('pulseRuntimeControl/cutover').get();
      if (control.get('standaloneBomReadOnly') === true) {
        throw new ErrorType('permission-denied', 'Standalone BOM is read-only. Open this project in Pulse to make changes.');
      }
    }
    return handler(request);
  };
}

function guardBomHttpWrite({ db, auth, handler }) {
  return async function guardedBomHttpWrite(request, response) {
    if (request.method !== 'POST') return handler(request, response);

    const control = await db.doc('pulseRuntimeControl/cutover').get();
    if (control.get('standaloneBomReadOnly') !== true) return handler(request, response);

    const token = /^Bearer (\S+)$/.exec(request.get('Authorization') || '')?.[1];
    const reject = () => {
      response.set('Access-Control-Allow-Origin', '*');
      return response.status(403).json({ error: 'Open the project in Pulse to make changes.' });
    };
    let actor;
    try { if (token) actor = await auth.verifyIdToken(token, true); }
    catch { return reject(); }
    const projectId = request.body?.projectId;
    if (actor?.bomPulseSession !== true || actor.status !== 'approved'
        || typeof projectId !== 'string' || !projectId || projectId.includes('/')
        || projectId === '.' || projectId === '..') return reject();

    const project = await db.collection('projects').doc(projectId).get();
    const members = project.get('memberIds');
    if (!project.exists || (actor.role !== 'admin' && members !== null
        && !(Array.isArray(members) && members.includes(actor.uid)))) return reject();
    return handler(request, response);
  };
}

module.exports = { guardBomCallableWrite, guardBomHttpWrite };
