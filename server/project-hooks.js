import { fail } from './route-validation.js';

const inherited = Object.freeze({ trusted: true, hooks: 'inherit' });

export function projectAccess(db, workspaceId) {
  return db.prefs?.agentAccessByWorkspace?.[workspaceId] ?? inherited;
}

export function registerProjectHooks({ route, store, sessions }) {
  const { db } = store;
  const endpoint = '/api/projects/:id/hooks';
  const read = id => {
    if (!db.workspaces.some(w => w.id === id && !w.kind)) fail(404, 'Проект не найден');
    const { trusted, hooks } = projectAccess(db, id);
    return { trusted, hooks };
  };
  route('GET', endpoint, ({ params }) => read(params.id));
  route('PUT', endpoint, ({ params: { id }, body }) => {
    const current = read(id);
    if (!body || typeof body !== 'object' || !Object.keys(body).length ||
        Object.keys(body).some(k => k !== 'trusted' && k !== 'hooks') ||
        ('trusted' in body && typeof body.trusted !== 'boolean') ||
        ('hooks' in body && !['inherit', 'off'].includes(body.hooks))) {
      fail(400, 'Укажите trusted (true или false) или hooks (inherit или off)');
    }
    const next = { ...current, ...body };
    if (next.trusted === current.trusted && next.hooks === current.hooks) return current;
    const previous = db.prefs;
    const byId = { ...previous?.agentAccessByWorkspace };
    if (next.trusted && next.hooks === 'inherit') delete byId[id];
    else byId[id] = next;
    db.prefs = { ...previous, agentAccessByWorkspace: byId };
    try { store.commitDb(); }
    catch (error) { db.prefs = previous; throw error; }
    sessions.projectAccessChanged(id);
    return next;
  });
}
