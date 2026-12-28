/** Trusted fragments embedded in the existing Factory controller and CSP-hashed document. */
export const FACTORY_ADMINISTRATION_CSS = `
.factory-form { display: grid; gap: 12px; }
.factory-field { display: grid; gap: 5px; }
.factory-field input, .factory-field select, .factory-field textarea, .factory-select {
  width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid var(--border-strong);
  border-radius: 6px; background: var(--console); color: var(--text); font: 12px var(--mono);
}
.factory-field textarea { min-height: 80px; resize: vertical; }
.factory-body .factory-actions { flex-wrap: wrap; }
.factory-body button:disabled { cursor: wait; opacity: 0.6; }
`;

export const FACTORY_ADMINISTRATION_HTML = `
    <section id="factory-panel-admin" class="factory-panel" hidden>
      <h2>Repository administration</h2>
      <p>Discover installed repositories or enter an owner/repo to add it using coordinator defaults.</p>
      <p class="factory-actions">
        <button id="factory-btn-discover" type="button" class="factory-btn">Discover repositories</button>
        <button id="factory-btn-load-scopes" type="button" class="factory-btn">Load configured scopes</button>
      </p>
      <p id="factory-discovery-status" class="factory-status" role="status" aria-live="polite"></p>
      <label for="factory-repositories">Discovered repositories</label>
      <select id="factory-repositories" class="factory-select"></select>
      <p id="factory-scopes-status" class="factory-status" role="status" aria-live="polite"></p>
      <label for="factory-configured-scopes">Configured scopes (including disabled scopes)</label>
      <select id="factory-configured-scopes" class="factory-select"></select>
      <p class="factory-actions">
        <button id="factory-btn-new-scope" type="button" class="factory-btn">Add repository</button>
        <button id="factory-btn-reload-scope" type="button" class="factory-btn" hidden>Reload selected scope and discard edits</button>
      </p>
      <h3 id="factory-scope-heading">Add repository</h3>
      <p id="factory-scope-revision" class="factory-status"></p>
      <form id="factory-scope-form" class="factory-form" novalidate>
        <label class="factory-field" for="factory-repo-scope">Repository (owner/repo)
          <input id="factory-repo-scope" type="text" placeholder="owner/repo" maxlength="140" required spellcheck="false" autocomplete="off">
        </label>
        <label class="factory-field" for="factory-eligible-label">Eligible label
          <input id="factory-eligible-label" type="text" value="postbox" maxlength="128" required>
        </label>
        <label class="factory-field" for="factory-qa-stage">QA stage
          <select id="factory-qa-stage"><option value="required">Required</option><option value="off">Off</option></select>
        </label>
        <label class="factory-field" for="factory-coordination-mode">Coordination mode
          <select id="factory-coordination-mode"><option value="hybrid">Hybrid</option><option value="team_lead">Team lead</option></select>
        </label>
        <label class="factory-field" for="factory-max-concurrent">Maximum concurrent work
          <input id="factory-max-concurrent" type="number" value="1" min="1" max="32" step="1" required>
        </label>
        <label class="factory-field" for="factory-required-checks">Required checks (one per line)
          <textarea id="factory-required-checks" spellcheck="false"></textarea>
        </label>
        <label for="factory-scope-enabled"><input id="factory-scope-enabled" type="checkbox" checked> Enabled</label>
        <p><button id="factory-btn-save-scope" type="submit" class="factory-btn factory-btn-accent">Save repository</button></p>
      </form>
      <p id="factory-admin-status" class="factory-status" role="status" aria-live="polite"></p>
      <p id="factory-labels-status" class="factory-status" role="status" aria-live="polite"></p>
      <p class="factory-actions">
        <button id="factory-btn-load-labels" type="button" class="factory-btn" hidden>Check repository labels</button>
        <button id="factory-btn-create-label" type="button" class="factory-btn" hidden>Create missing eligible label</button>
      </p>
      <div id="factory-panel-invite" class="factory-form" hidden>
        <h3>Runner invite</h3>
        <p>Invite one runner for development, review and QA, with one concurrent slot.</p>
        <p id="factory-invite-availability" class="factory-status"></p>
        <p><button id="factory-btn-mint-invite" type="button" class="factory-btn factory-btn-accent">Mint Runner Invite</button></p>
        <div id="factory-invite-result" class="factory-form" hidden>
          <label for="factory-join-command">Run this command on the runner</label>
          <input id="factory-join-command" class="factory-enroll-command factory-mono" type="text" readonly="readonly" spellcheck="false" autocomplete="off">
          <p><button id="factory-btn-copy-join" type="button" class="factory-btn">Copy postbox join command</button></p>
        </div>
        <p id="factory-invite-status" class="factory-status" role="status" aria-live="polite"></p>
      </div>
    </section>
`;
/** Runs inside createFactoryPortalController; authority stays in its private cookie session. */
export const FACTORY_ADMINISTRATION_SCRIPT = String.raw`
  var administration;
  var editableFields = ['repo-scope', 'eligible-label', 'qa-stage', 'coordination-mode', 'max-concurrent', 'required-checks', 'scope-enabled'];
  function operator() { return Boolean(state.session && state.session.role === 'operator' && !authenticating && !signingOut); }
  function adminNote(id, message, error) {
    var node = el('factory-' + id);
    node.textContent = message;
    node.className = 'factory-status' + (error ? ' factory-status-error' : '');
  }
  function validRepository(value) { return typeof value === 'string' && /^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(value); }
  function scopeMetadata(scope) {
    if (!record(scope) || typeof scope.scopeId !== 'string' || !scope.scopeId ||
        !validRepository(scope.repoScope) || !Number.isSafeInteger(scope.revision) || scope.revision < 1 ||
        typeof scope.eligibleLabel !== 'string' || !scope.eligibleLabel || scope.eligibleLabel.length > 128 ||
        !Number.isInteger(scope.maxConcurrent) || scope.maxConcurrent < 1 || scope.maxConcurrent > 32 ||
        typeof scope.enabled !== 'boolean' || !Array.isArray(scope.requiredChecks) ||
        scope.requiredChecks.length > 32 || !scope.requiredChecks.every(function (check) { return typeof check === 'string' && check.length > 0 && check.length <= 128; }) ||
        (scope.qaStage !== undefined && ['required', 'off'].indexOf(scope.qaStage) < 0) ||
        (scope.coordinationMode !== undefined && ['hybrid', 'team_lead'].indexOf(scope.coordinationMode) < 0)) return null;
    return { scopeId: scope.scopeId, repoScope: scope.repoScope, revision: scope.revision,
      eligibleLabel: scope.eligibleLabel, qaStage: scope.qaStage || 'required',
      coordinationMode: scope.coordinationMode || 'hybrid', maxConcurrent: scope.maxConcurrent,
      requiredChecks: scope.requiredChecks.slice(), enabled: scope.enabled };
  }
  function choice(select, value, label) {
    var option = document.createElement('option');
    option.value = value; option.textContent = label; select.appendChild(option);
  }
  function renderChoices() {
    var repositories = el('factory-repositories');
    var previous = repositories.value;
    repositories.textContent = '';
    choice(repositories, '', 'Select a repository');
    administration.repositories.forEach(function (repo) { choice(repositories, repo, repo); });
    repositories.value = administration.repositories.indexOf(previous) >= 0 ? previous : '';
    var scopes = el('factory-configured-scopes');
    scopes.textContent = '';
    choice(scopes, '', 'Select a configured scope');
    administration.scopes.forEach(function (scope) {
      choice(scopes, scope.scopeId, scope.repoScope + ' · ' + scope.scopeId + ' · revision ' + scope.revision + (scope.enabled ? ' · enabled' : ' · disabled'));
    });
    scopes.value = administration.editor.scope ? administration.editor.scope.scopeId : '';
  }
  function rememberScopes(scopes) {
    scopes.forEach(function (scope) {
      var index = administration.scopes.findIndex(function (existing) { return existing.scopeId === scope.scopeId; });
      if (index < 0) administration.scopes.push(scope);
      else if (administration.scopes[index].revision <= scope.revision) administration.scopes[index] = scope;
    });
    renderChoices();
  }
  function clearInvite() {
    administration.editor.command = '';
    el('factory-join-command').value = '';
    el('factory-invite-result').hidden = true;
    adminNote('invite-status', '');
  }
  function setScopeEditor(scope, repository) {
    administration.editor = { scope: scope, saving: false, labelsPending: false, missingLabel: false, minting: false, command: '' };
    el('factory-repo-scope').value = scope ? scope.repoScope : repository || '';
    el('factory-repo-scope').readOnly = Boolean(scope);
    el('factory-eligible-label').value = scope ? scope.eligibleLabel : 'postbox';
    el('factory-qa-stage').value = scope ? scope.qaStage : 'required';
    el('factory-coordination-mode').value = scope ? scope.coordinationMode : 'hybrid';
    el('factory-max-concurrent').value = scope ? String(scope.maxConcurrent) : '1';
    el('factory-required-checks').value = scope ? scope.requiredChecks.join('\n') : '';
    el('factory-scope-enabled').checked = scope ? scope.enabled : true;
    el('factory-scope-heading').textContent = scope ? 'Edit repository scope' : 'Add repository';
    el('factory-scope-revision').textContent = scope ? 'Revision ' + scope.revision : '';
    el('factory-configured-scopes').value = scope ? scope.scopeId : '';
    adminNote('admin-status', ''); adminNote('labels-status', ''); clearInvite();
    renderAdministration();
    if (scope) void loadLabels();
  }
  function clearAdministration() {
    administration = { repositories: [], scopes: [], catalogVersion: 0, discovery: null, scopesRequest: null, editor: {} };
    adminNote('discovery-status', ''); adminNote('scopes-status', '');
    setScopeEditor(null);
    renderChoices();
  }
  function renderAdministration() {
    var editor = administration.editor;
    var authorized = operator();
    el('factory-panel-admin').hidden = state.view !== 'factory' || !authorized;
    el('factory-btn-discover').disabled = Boolean(administration.discovery) || !authorized;
    el('factory-btn-load-scopes').disabled = Boolean(administration.scopesRequest) || !authorized;
    el('factory-btn-reload-scope').hidden = !editor.scope;
    el('factory-btn-reload-scope').disabled = Boolean(administration.scopesRequest) || editor.saving || !authorized;
    editableFields.forEach(function (id) { el('factory-' + id).disabled = editor.saving || !authorized; });
    el('factory-btn-save-scope').disabled = editor.saving || !authorized;
    el('factory-scope-form').setAttribute('aria-busy', editor.saving ? 'true' : 'false');
    el('factory-btn-load-labels').hidden = !editor.scope;
    el('factory-btn-load-labels').disabled = editor.labelsPending || editor.saving || !authorized;
    el('factory-btn-create-label').hidden = !editor.missingLabel || !authorized;
    el('factory-btn-create-label').disabled = editor.labelsPending || editor.saving || !authorized;
    el('factory-panel-invite').hidden = !editor.scope || !authorized;
    el('factory-btn-mint-invite').disabled = !editor.scope || !editor.scope.enabled || editor.minting || editor.saving || !authorized;
    el('factory-invite-availability').textContent = editor.scope && !editor.scope.enabled ? 'Enable and save this scope to mint a runner invite.' : '';
    el('factory-invite-result').hidden = !editor.command || !authorized;
  }
  // Both the session and selected editor must still be current after fetch, JSON and clipboard awaits.
  function adminCurrent(editor) {
    // Administration is replaced on logout, identity change or authority loss. Resource
    // sessionVersion also changes on access expansion, which must retain this editor.
    var owner = administration;
    return function () { return operator() && owner === administration && (!editor || editor === administration.editor); };
  }
  async function adminRequest(path, body, current, status) {
    try {
      var init = body === undefined ? { cache: 'no-store', credentials: 'same-origin' }
        : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-csrf-token': state.session.csrfToken }, body: JSON.stringify(body) };
      var res = await fetch('/v1/portal/factory' + path, init);
      if (!current()) return null;
      if (res.status === 401) {
        clearSession(); note('Session expired or operator access was revoked. Sign in again.', true); render(); return null;
      }
      if (res.status === 403) {
        var operation = status === 'labels-status' ? 'Repository label operation'
          : status === 'invite-status' ? 'Runner invite creation'
          : status === 'discovery-status' ? 'Repository discovery'
          : status === 'scopes-status' ? 'Configured scope loading' : 'Repository save';
        adminNote(status, operation + ' was denied. Check repository permissions and coordinator prerequisites, then try again.', true);
        // GitHub permissions, accepted designs and trusted defaults can all deny an
        // operation while the cookie session is still valid. Check /me after this denial;
        // an already-running identity read may have captured standing before it changed.
        await loadMe({ background: true, preserveOnUnavailable: true, fresh: true });
        return null;
      }
      if (!res.ok) {
        var message = res.status === 409 ? 'Conflict: the scope or coordinator defaults changed. Load configured scopes and select the repository, or reload the selected scope. Review your settings and save again.'
          : res.status === 400 ? 'Validation failed. Check the repository and settings.'
          : res.status === 422 ? 'Repository administration is unavailable or these settings are unsupported.'
          : res.status >= 500 ? 'Upstream service unavailable. Try again.'
          : 'Cannot complete this request (HTTP ' + res.status + ').';
        adminNote(status, message, true); return null;
      }
      var result = await res.json();
      return current() ? { body: result } : null;
    } catch (e) {
      if (current()) adminNote(status, 'Cannot reach the coordinator or read its response. Try again.', true);
      return null;
    }
  }
  function unsupported(status) { adminNote(status, 'Cannot read the coordinator response: unsupported data.', true); }
  async function loadScopes(reload) {
    if (!operator() || administration.scopesRequest) return;
    var owner = administration, editor = owner.editor, current = adminCurrent(), catalogVersion = owner.catalogVersion;
    owner.scopesRequest = {};
    adminNote('scopes-status', 'Loading configured scopes…'); renderAdministration();
    var result = await adminRequest('/scopes', undefined, current, 'scopes-status');
    if (!current()) return;
    owner.scopesRequest = null;
    if (result && catalogVersion === owner.catalogVersion) {
      var scopes = record(result.body) && Array.isArray(result.body.scopes) ? result.body.scopes.map(scopeMetadata) : null;
      if (!scopes || scopes.some(function (scope) { return !scope; })) unsupported('scopes-status');
      else {
        owner.scopes = scopes;
        owner.catalogVersion++;
        renderChoices();
        adminNote('scopes-status', scopes.length ? 'Configured scopes loaded.' : 'No configured scopes.');
        if (owner.editor.scope) {
          var latest = scopes.find(function (scope) { return scope.scopeId === owner.editor.scope.scopeId; });
          if (latest && reload && owner.editor === editor) setScopeEditor(latest);
          else if (!latest) { setScopeEditor(null); adminNote('admin-status', 'The selected scope is no longer available.', true); }
        }
      }
    } else if (result) adminNote('scopes-status', 'Settings changed while scopes were loading. Load configured scopes again.');
    renderAdministration();
  }
  async function discoverRepositories() {
    if (!operator() || administration.discovery) return;
    var owner = administration, current = adminCurrent(), catalogVersion = owner.catalogVersion;
    owner.discovery = {};
    adminNote('discovery-status', 'Loading repositories…'); renderAdministration();
    var scopes = loadScopes(false);
    var result = await adminRequest('/repositories', undefined, current, 'discovery-status');
    if (current()) {
      owner.discovery = null;
      if (result) {
        var repositories = record(result.body) && Array.isArray(result.body.repositories) ? result.body.repositories : null;
        var configured = [];
        var valid = repositories && repositories.every(function (repo) {
          if (!record(repo) || !validRepository(repo.repoScope) || !Array.isArray(repo.scopes)) return false;
          var scopes = repo.scopes.map(scopeMetadata);
          if (scopes.some(function (scope) { return !scope; })) return false;
          configured = configured.concat(scopes); return true;
        });
        if (!valid) unsupported('discovery-status');
        else {
          owner.repositories = repositories.map(function (repo) { return repo.repoScope; });
          if (catalogVersion === owner.catalogVersion) rememberScopes(configured);
          else renderChoices();
          adminNote('discovery-status', repositories.length ? 'Select a repository or enter owner/repo below.' : 'No repositories discovered. You can enter owner/repo below.');
        }
      }
      renderAdministration();
    }
    await scopes;
  }
  function settingsFromForm() {
    var label = el('factory-eligible-label').value.trim();
    if (!label || label.length > 128 || /[\x00-\x1f\x7f]/.test(label)) throw new Error('Eligible label must contain 1–128 characters without control characters.');
    var qa = el('factory-qa-stage').value, mode = el('factory-coordination-mode').value;
    if (['required', 'off'].indexOf(qa) < 0) throw new Error('Select a valid QA stage.');
    if (['hybrid', 'team_lead'].indexOf(mode) < 0) throw new Error('Select a valid coordination mode.');
    var maximum = el('factory-max-concurrent').value.trim(), slots = Number(maximum);
    if (!/^\d+$/.test(maximum) || !Number.isInteger(slots) || slots < 1 || slots > 32) throw new Error('Maximum concurrent work must be an integer from 1 to 32.');
    var checks = el('factory-required-checks').value.split(/\r?\n/).map(function (check) { return check.trim(); }).filter(Boolean);
    if (checks.length > 32 || checks.some(function (check, index) { return check.length > 128 || checks.indexOf(check) !== index; })) throw new Error('Required checks must be at most 32 unique names of 1–128 characters, one per line.');
    return { eligibleLabel: label, qaStage: qa, coordinationMode: mode, maxConcurrent: slots, requiredChecks: checks, enabled: el('factory-scope-enabled').checked };
  }
  async function saveScope(event) {
    event.preventDefault();
    if (!operator() || administration.editor.saving) return;
    var editor = administration.editor;
    var repository = el('factory-repo-scope').value.trim(), settings;
    try {
      if (!validRepository(repository)) throw new Error('Enter a valid owner/repo, without a URL or extra path.');
      settings = settingsFromForm();
    } catch (e) { adminNote('admin-status', e.message, true); return; }
    if (!state.session.csrfToken) { adminNote('admin-status', 'Cannot save without a current session. Sign in again.', true); return; }
    // Saving starts a new editor generation so earlier label/invite reads cannot restore old state.
    editor = { scope: editor.scope, saving: true, labelsPending: false, missingLabel: false, minting: false, command: '' };
    administration.editor = editor;
    var current = adminCurrent(editor);
    clearInvite(); adminNote('labels-status', '');
    adminNote('admin-status', 'Saving repository settings…'); renderAdministration();
    var request = editor.scope ? { scopeId: editor.scope.scopeId, expectedRevision: editor.scope.revision, settings: settings }
      : { repoScope: repository, expectedRevision: 0, settings: settings };
    var result = await adminRequest(editor.scope ? '/scopes/settings' : '/repositories/onboard', request, current, 'admin-status');
    if (!current()) return;
    editor.saving = false;
    if (result) {
      var saved = scopeMetadata(result.body);
      if (!saved || saved.repoScope.toLowerCase() !== repository.toLowerCase() ||
          (editor.scope && (saved.scopeId !== editor.scope.scopeId || saved.revision <= editor.scope.revision))) unsupported('admin-status');
      else {
        administration.catalogVersion++;
        rememberScopes([saved]); setScopeEditor(saved);
        adminNote('admin-status', 'Saved revision ' + saved.revision + '. Mint a runner invite below.');
      }
    }
    renderAdministration();
  }
  async function loadLabels() {
    if (!operator()) return;
    var editor = administration.editor, current = adminCurrent(editor);
    if (!editor.scope || editor.labelsPending || editor.saving) return;
    editor.labelsPending = true; editor.missingLabel = false;
    adminNote('labels-status', 'Loading repository labels…'); renderAdministration();
    var result = await adminRequest('/repositories/labels?scopeId=' + encodeURIComponent(editor.scope.scopeId), undefined, current, 'labels-status');
    if (!current()) return;
    editor.labelsPending = false;
    if (result) {
      var labels = record(result.body) && Array.isArray(result.body.labels) ? result.body.labels : null;
      if (!labels || !labels.every(function (label) { return record(label) && typeof label.name === 'string'; })) unsupported('labels-status');
      else {
        editor.missingLabel = !labels.some(function (label) { return label.name.toLowerCase() === editor.scope.eligibleLabel.toLowerCase(); });
        adminNote('labels-status', 'Eligible label "' + editor.scope.eligibleLabel + '" ' + (editor.missingLabel ? 'is missing. Create it explicitly below.' : 'exists.'));
      }
    }
    renderAdministration();
  }
  async function createLabel() {
    if (!operator()) return;
    var editor = administration.editor, current = adminCurrent(editor);
    if (!editor.scope || !editor.missingLabel || editor.labelsPending || editor.saving) return;
    editor.labelsPending = true;
    adminNote('labels-status', 'Creating missing eligible label…'); renderAdministration();
    var result = await adminRequest('/repositories/labels/ensure', { scopeId: editor.scope.scopeId, name: editor.scope.eligibleLabel }, current, 'labels-status');
    if (!current()) return;
    editor.labelsPending = false;
    if (result) {
      if (!record(result.body) || typeof result.body.name !== 'string' || result.body.name.toLowerCase() !== editor.scope.eligibleLabel.toLowerCase()) unsupported('labels-status');
      else { editor.missingLabel = false; adminNote('labels-status', 'Eligible label "' + editor.scope.eligibleLabel + '" is ready.'); }
    }
    renderAdministration();
  }
  async function mintInvite() {
    if (!operator()) return;
    var editor = administration.editor, current = adminCurrent(editor);
    if (!editor.scope || !editor.scope.enabled || editor.minting || editor.saving) return;
    editor.minting = true;
    adminNote('invite-status', 'Minting runner invite…'); renderAdministration();
    var result = await adminRequest('/invites/create', { scopeId: editor.scope.scopeId, allowedRoles: ['dev', 'reviewer', 'qa'], maxSlotsCeiling: 1, maxUses: 1 }, current, 'invite-status');
    if (!current()) return;
    editor.minting = false;
    if (result) {
      var body = result.body;
      if (!record(body) || typeof body.joinCommand !== 'string' || !body.joinCommand.startsWith('postbox join ') ||
          body.joinCommand.length > 4096 || /[\x00-\x1f\x7f]/.test(body.joinCommand) ||
          !record(body.invite) || body.invite.scopeId !== editor.scope.scopeId) unsupported('invite-status');
      else {
        editor.command = body.joinCommand;
        el('factory-join-command').value = editor.command;
        adminNote('invite-status', 'Runner invite ready. Copy the command and run it on your runner.');
      }
    }
    renderAdministration();
  }
  async function copyJoin() {
    if (!operator()) return;
    var editor = administration.editor, current = adminCurrent(editor), command = editor.command;
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      if (current() && editor.command === command) adminNote('invite-status', 'Copied postbox join command.');
    } catch (e) {
      if (!current() || editor.command !== command) return;
      el('factory-join-command').focus(); el('factory-join-command').select();
      adminNote('invite-status', 'Clipboard unavailable. Select and copy the command above.');
    }
  }
  function initializeAdministration() {
    clearAdministration();
    el('factory-btn-discover').addEventListener('click', discoverRepositories);
    el('factory-btn-load-scopes').addEventListener('click', function () { return loadScopes(false); });
    el('factory-btn-reload-scope').addEventListener('click', function () { return loadScopes(true); });
    el('factory-repositories').addEventListener('change', function () {
      if (!operator()) return;
      var repository = el('factory-repositories').value;
      if (administration.repositories.indexOf(repository) < 0) return;
      var configured = administration.scopes.filter(function (scope) { return scope.repoScope.toLowerCase() === repository.toLowerCase(); });
      setScopeEditor(configured.length === 1 ? configured[0] : null, repository);
      if (configured.length > 1) adminNote('admin-status', 'This repository has multiple configured scopes. Select one above to edit.', true);
    });
    el('factory-configured-scopes').addEventListener('change', function () {
      if (!operator()) return;
      var scope = administration.scopes.find(function (scope) { return scope.scopeId === el('factory-configured-scopes').value; });
      if (scope) setScopeEditor(scope);
    });
    el('factory-btn-new-scope').addEventListener('click', function () { if (operator()) setScopeEditor(null); });
    el('factory-scope-form').addEventListener('submit', saveScope);
    el('factory-btn-load-labels').addEventListener('click', loadLabels);
    el('factory-btn-create-label').addEventListener('click', createLabel);
    el('factory-btn-mint-invite').addEventListener('click', mintInvite);
    el('factory-btn-copy-join').addEventListener('click', copyJoin);
  }
`;
