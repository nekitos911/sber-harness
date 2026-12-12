import fs from 'node:fs';
import path from 'node:path';
import * as git from './git.js';
import { samePath, insidePath } from './workspace-paths.js';

export function createSessionPlacement(store, { worktrees = git.worktrees, localWorktree = git.localWorktree } = {}) {
  const { db } = store;
  const wtLists = new Map(); // repo path -> { at, list } (git worktree list, 30 s)
  async function worktreesOf(repo, fresh = false) {
    const hit = wtLists.get(repo);
    if (!fresh && hit && Date.now() - hit.at < 30000) return hit.list;
    const list = await worktrees(repo).catch(() => []);
    wtLists.set(repo, { at: Date.now(), list });
    return list;
  }

  /**
   * Where a session lives for grouping: { workspaceId, worktreePath, system }. Anything under the harness's own data
   * folder (login terminal, model discovery, default chat folders) is `system` and belongs to no project; otherwise the
   * worktree whose root contains the cwd (longest prefix, a sub-folder included) and its repository; otherwise the
   * deepest registered folder.
   */
  function sharedFolderPlacement(cwd) {
    const root = db.workspaces.find(w => w.kind === 'root' && samePath(w.path, cwd));
    return root && { workspaceId: root.id, worktreePath: null, system: false, branch: null };
  }

  function idlePlacement(cwd, selected) {
    const system = ['chats', 'terms', 'runs'].some((d) => insidePath(path.join(store.dataDir, d), cwd));
    if (system) return { workspaceId: null, worktreePath: null, system, branch: null };
    const shared = sharedFolderPlacement(cwd);
    if (shared) return shared;
    const tree = localWorktree(cwd);
    if (!tree) {
      const folders = db.workspaces.filter(w => !w.isGit && insidePath(w.path, cwd));
      const folder = folders.sort((a, b) => b.path.length - a.path.length)[0];
      return { workspaceId: folder?.id ?? null, worktreePath: null, system, branch: null };
    }

    const placement = { worktreePath: tree.root, worktreeKind: tree.linked ? 'linked' : 'main', system, branch: tree.branch };
    const exact = db.workspaces.find((w) => w.isGit && samePath(w.path, tree.root));
    if (exact && !tree.linked) return { workspaceId: exact.id, ...placement };

    const mainPath = tree.linked && path.basename(tree.commonDir) === '.git' ? path.dirname(tree.commonDir) : null;
    const mayOwnTree = (w) => {
      if (!w?.isGit) return false;
      const owner = localWorktree(w.path);
      return owner && !owner.linked && samePath(owner.commonDir, tree.commonDir);
    };
    const main = mainPath && db.workspaces.find((w) => w.isGit && samePath(w.path, mainPath));
    const cached = !main && tree.linked && db.workspaces.find((w) => wtLists.get(w.path)?.list.some((t) => t.available !== false && samePath(t.path, tree.root)));
    const owner = [selected, main, cached].find(mayOwnTree);
    return { workspaceId: owner?.id ?? exact?.id ?? null, ...placement };
  }

  async function placeFor(cwd, { selected, fresh = false, retry = true } = {}) {
    // the harness's own folders (default chat folders, login terminal, model discovery, run files); a projects
    // folder inside the data dir (the demo's <dataDir>/projects) is an ordinary place
    if (['chats', 'terms', 'runs'].some((d) => insidePath(path.join(store.dataDir, d), cwd))) return { workspaceId: null, worktreePath: null, system: true };
    const shared = sharedFolderPlacement(cwd);
    if (shared) return shared;
    // A chat opened from the sidebar already names its workspace. Confirm its location before scanning unrelated repos.
    if (selected?.isGit) {
      const exact = (await worktreesOf(selected.path, fresh)).find((wt) => wt.available !== false && samePath(wt.path, cwd));
      if (exact) return { workspaceId: selected.id, worktreePath: exact.path, worktreeKind: exact.main ? 'main' : 'linked', system: false };
    } else if (selected && samePath(selected.path, cwd)) {
      // A normal projects folder has no enclosing .git directory (or .git file for a linked worktree).
      let dir = cwd;
      while (!fs.existsSync(path.join(dir, '.git'))) {
        const parent = path.dirname(dir);
        if (parent === dir) return { workspaceId: selected.id, worktreePath: null, system: false };
        dir = parent;
      }
    }
    let best = null;
    // all repos at once: one git process each, never one after another (17 repos × a slow git on Windows = seconds)
    const lists = await Promise.all(db.workspaces.filter((x) => x.isGit).map(async (w) => [w, await worktreesOf(w.path, fresh)]));
    for (const [w, list] of lists) {
      for (const t of list) {
        if (t.available !== false && insidePath(t.path, cwd) && (!best || t.path.length > best.path.length)) best = { id: w.id, path: t.path, main: t.main };
      }
    }
    // a worktree created in the last 30 s is not in the cache yet — but a registered non-git folder (the projects folder,
    // a plain folder) is never inside a worktree, so a chat there never pays for a fresh scan of every repo
    const knownFolder = db.workspaces.some((w) => !w.isGit && samePath(w.path, cwd));
    if (!best && !fresh && retry && !knownFolder) return placeFor(cwd, { fresh: true });
    if (best) return { workspaceId: best.id, worktreePath: best.path, worktreeKind: best.main ? 'main' : 'linked', system: false };
    const folder = db.workspaces.filter((w) => insidePath(w.path, cwd)).sort((a, b) => b.path.length - a.path.length)[0];
    return { workspaceId: folder?.id ?? null, worktreePath: null, system: false };
  }

  /**
   * Startup, one pass over the cached worktree lists: sessions saved before the repo-first rule that sit in a
   * repository's worktree but are attached to a folder workspace merely containing it move to that repository.
   */
  async function reresolveWorkspaces() {
    let moved = 0;
    // Только на время этого прохода. У спящих чатов выбор зависит ещё и от текущего проекта.
    const placements = new Map();
    for (const s of db.sessions.filter((x) => !x.virtual && x.cwd)) {
      const cur = db.workspaces.find((w) => w.id === s.workspaceId);
      const dormant = s.kind === 'chat' && s.role === 'solo' && s.status === 'idle' && !s.externalSessionId &&
        s.settingsPath && !fs.existsSync(s.settingsPath);
      let place = dormant ? idlePlacement(s.cwd, cur) : placements.get(s.cwd);
      if (!place) {
        place = await placeFor(s.cwd, { retry: false });
        placements.set(s.cwd, place);
      }
      // a repository found for the worktree wins; a session outside any worktree keeps the folder it had
      const workspaceId = place.system ? null : place.worktreePath ? place.workspaceId : cur ? s.workspaceId : place.workspaceId;
      if (s.workspaceId !== workspaceId || (s.worktreePath ?? null) !== place.worktreePath || (s.worktreeKind ?? null) !== (place.worktreeKind ?? null) || !!s.system !== place.system) {
        Object.assign(s, { workspaceId, worktreePath: place.worktreePath, worktreeKind: place.worktreeKind ?? null, system: place.system });
        moved++;
      }
    }
    const byId = new Map(db.sessions.map(s => [s.id, s]));
    for (const v of db.sessions.filter((x) => x.virtual)) {
      const p = byId.get(v.parentId);
      if (p) Object.assign(v, { workspaceId: p.workspaceId, worktreePath: p.worktreePath ?? null, worktreeKind: p.worktreeKind ?? null, system: !!p.system });
    }
    if (moved) {
      store.save();
      console.log(`[harness] ${moved} session(s) re-grouped (worktree / repository / harness system folder)`);
    }
    return moved;
  }

  return { idlePlacement, placeFor, reresolveWorkspaces };
}
