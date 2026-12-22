// FuelMate UI module: actions/data
Object.assign(ui, {
async downloadBackup(filenamePrefix = 'fuelmate_backup') {
                const json = JSON.stringify(store.data);
                const blob = new Blob([json], {type: 'application/json'});
                const ts = new Date().toISOString().replace(/[:]/g, '').slice(0, 15);
                return utils.downloadBlob(blob, `${filenamePrefix}_${ts}.json`);
            },

async exportData() {
                await this.downloadBackup();
                // A browser download request cannot prove that iOS saved the file.
                if (!confirm(utils.t('confirm_backup_saved'))) return;
                const previous = store.data.settings.lastBackupDate;
                store.data.settings.lastBackupDate = new Date().toISOString();
                try { await store.saveData(); }
                catch (error) { store.data.settings.lastBackupDate = previous; throw error; }
                this.render();
            },

exportCSV() { return utils.exportCSV(); },

importData(input) {
                const file = input.files[0];
                if (!file) return;

                const fileName = file.name || 'backup.json';
                const fileSize = file.size || 0;

                const reader = new FileReader();
                reader.onload = async (e) => {
                    try {
                        const data = JSON.parse(e.target.result);
                        await this.importPayload(data, fileName, fileSize);
                    } catch (err) {
                        console.error(err);
                        alert(utils.t('err_file'));
                    } finally {
                        input.value = '';
                    }
                };
                reader.readAsText(file);
            },

            // Shared by file restore and backend restore: validate the payload,
            // show the current-vs-incoming summary, and only import after the
            // user confirms (an automatic local backup is taken first).
            // Returns true when the summary was shown, false when invalid.
            // options.onImported(data) runs after a confirmed import, before reload.
            async importPayload(data, fileName, fileSize, options = {}) {
const validation = utils.validateImportData(data);
                if (!validation.ok) {
                    const orphan = validation.warnings?.find(w => w.code === 'orphan_logs');
                    alert(orphan ? utils.t('import_orphan_vehicle').replace('{n}', orphan.count) : utils.t('import_invalid'));
                    return;
                }

const currentSummary = utils.summarizeImportData(store.data);
                const incomingSummary = validation.summary;
                const topTypes = (counts) => Object.entries(counts)
                    .sort((a,b) => b[1]-a[1])
                    .slice(0, 6)
                    .map(([k,v]) => `${k}: ${v}`)
                    .join(', ');

                const warningText = validation.warnings?.some(w => w.code === 'orphan_logs')
                    ? `<div class="text-xs text-amber-700 bg-amber-50 p-3 rounded-xl border border-amber-200">${utils.t('import_warn')} (${validation.warnings.find(w=>w.code==='orphan_logs').count} orphan logs)</div>`
                    : `<div class="text-xs text-amber-700 bg-amber-50 p-3 rounded-xl border border-amber-200">${utils.t('import_warn')}</div>`;

                ui.openModal(`
                            <div class="space-y-4">
                                <div class="flex items-center justify-between">
                                    <h2 class="text-xl font-bold theme-text-heading">${utils.t('import_summary')}</h2>
                                    <button onclick="ui.closeModal()" class="text-slate-400"><span class="material-icons">close</span></button>
                                </div>

                                ${warningText}

                                <div class="theme-bg-card p-4 rounded-2xl border theme-border">
                                    <div class="text-xs theme-text-sub uppercase tracking-wider mb-2">${utils.t('import_file')}</div>
                                    <div class="font-bold theme-text-heading">${utils.escapeHtml(fileName)}</div>
                                    <div class="text-xs theme-text-sub">${utils.formatFileSize(fileSize)}</div>
                                </div>

                                <div class="grid grid-cols-2 gap-3">
                                    <div class="theme-bg-card p-4 rounded-2xl border theme-border">
                                        <div class="text-xs theme-text-sub uppercase tracking-wider mb-2">${utils.t('import_current')}</div>
                                        <div class="text-sm font-bold theme-text-heading">${utils.t('import_counts')}: ${currentSummary.vehiclesCount} / ${currentSummary.logsCount}</div>
                                        <div class="text-xs theme-text-sub mt-1">${utils.t('import_types')}: ${topTypes(currentSummary.typeCounts) || '--'}</div>
                                    </div>
                                    <div class="theme-bg-card p-4 rounded-2xl border theme-border">
                                        <div class="text-xs theme-text-sub uppercase tracking-wider mb-2">${utils.t('import_incoming')}</div>
                                        <div class="text-sm font-bold theme-text-heading">${utils.t('import_counts')}: ${incomingSummary.vehiclesCount} / ${incomingSummary.logsCount}</div>
                                        <div class="text-xs theme-text-sub mt-1">${utils.t('import_types')}: ${topTypes(incomingSummary.typeCounts) || '--'}</div>
                                    </div>
                                </div>

                                <div class="theme-bg-card p-4 rounded-2xl border theme-border">
                                    <div class="text-xs theme-text-sub uppercase tracking-wider mb-2">${utils.t('import_settings')}</div>
                                    <div class="text-xs theme-text-sub">
                                        units: ${utils.escapeHtml(incomingSummary.settings.units || '--')} • currency: ${utils.escapeHtml(incomingSummary.settings.currency || '--')} • language: ${utils.escapeHtml(incomingSummary.settings.language || '--')}
                                    </div>
                                </div>

                                <div class="flex gap-3">
                                    <button onclick="ui.closeModal()" class="flex-1 bg-slate-100 dark:bg-slate-800 theme-text-heading py-3 rounded-xl font-bold">${utils.t('cancel')}</button>
                                    <button id="confirm_import_btn" class="flex-1 grad-teal text-white py-3 rounded-xl font-bold shadow-lg">${utils.t('import_overwrite')}</button>
                                </div>
                            </div>
                        `);

document.getElementById('confirm_import_btn').onclick = async () => {
                    try {
                        // Backend restore skips the download-a-local-backup
                        // step: the backend keeps the previous versions, and
                        // downloads/native dialogs do not work inside the
                        // Space iframe. The summary above is the confirmation.
                        let backupName = null;
                        if (!options.skipLocalBackup) {
                            backupName = await ui.downloadBackup('fuelmate_autobackup');
                            if (!confirm(utils.t('confirm_import_backup_saved').replace('{name}', backupName))) return;
                        }

                        await store.importData(data, { overwrite: true });
                        try { await options.onImported?.(data); } catch (_) {}
                        if (backupName) alert(`${utils.t('import_autobackup')} ${backupName}\n${utils.t('success_import')}`);
                        location.reload();
                    } catch (err) {
                        console.error(err);
                        alert(utils.t('err_file'));
                    }
                };
                return true;
            },

            _backendText(en, zh) { return store.data.settings.language === 'zh' ? zh : en; },

            _backendError(error) {
                const messages = {
                    missing_token: ['Add your backend token first, then save settings.', '請先輸入後端 Token 並儲存設定。'],
                    invalid_token: ['The backend rejected the token. Check it and save again.', '後端拒絕咗呢個 Token，請檢查後再儲存。'],
                    invalid_url: ['Enter a valid HTTPS backend URL.', '請輸入有效 HTTPS 後端網址。'],
                    not_found: ['No backup on the backend yet.', '後端暫時未有備份。'],
                    backend_unreachable: ['Could not reach the backend. Check the URL and connection.', '未能連接後端，請檢查網址同網絡。'],
                    backend_error: ['The backend returned an error.', '後端傳回錯誤。'],
                    storage_unavailable: ['This browser could not save the token.', '瀏覽器未能儲存 Token。'],
                    sync_conflict: ['Sync conflict: both this device and the backend changed. Nothing was overwritten — choose a version in the banner.', '同步衝突：本機同後端都有新改動，未覆蓋任何一邊，請喺提示橫額揀用邊個版本。'],
                };
                const pair = messages[error?.message] || messages.backend_error;
                const base = this._backendText(pair[0], pair[1]);
                return error?.detail ? `${base} ${error.detail}` : base;
            },

            _setBackendStatus(text, kind) {
                const status = document.getElementById('backend_sync_status');
                if (!status) return;
                status.textContent = text;
                status.className = kind === 'ok' ? 'text-xs text-green-600' : kind === 'error' ? 'text-xs text-red-600' : 'text-xs theme-text-sub';
            },

            async saveBackendSettings() {
                const url = document.getElementById('backend_url')?.value?.trim() || '';
                const token = document.getElementById('backend_token')?.value?.trim() || '';
                try {
                    const normalized = FuelMateBackendSync.normalizeUrl(url);
                    FuelMateBackendSync.setUrl(normalized);
                    if (token) FuelMateBackendSync.setToken(token);
                    this.render();
                    // With a token saved, sync straight away: a fresh copy
                    // (e.g. inside the Space) pulls the backend records,
                    // a clean copy picks up newer backend changes.
                    FuelMateBackendSync.syncOnOpen({ force: true })
                        .then(() => this.render())
                        .catch(() => {});
                } catch (error) {
                    alert(this._backendError(error));
                }
            },

            async toggleBackendAutoBackup(element) {
                const previous = store.data.settings.backendAutoBackup !== false;
                store.data.settings.backendAutoBackup = Boolean(element.checked);
                try { await store.saveData(); this.render(); }
                catch (error) { store.data.settings.backendAutoBackup = previous; element.checked = previous; throw error; }
            },

            toggleBackendTokenVisibility() {
                const input = document.getElementById('backend_token');
                if (!input) return;
                const showing = input.type === 'text';
                input.type = showing ? 'password' : 'text';
                const icon = document.getElementById('backend_token_visibility_icon');
                if (icon) icon.textContent = showing ? 'visibility' : 'visibility_off';
            },

            async testBackendConnection() {
                this._setBackendStatus(this._backendText('Testing…', '正在測試…'));
                try {
                    const health = await FuelMateBackendSync.testConnection();
                    this._setBackendStatus(
                        this._backendText(
                            `Connected (v${health.version || '?'}, ${health.backups ?? 0} backup${health.backups === 1 ? '' : 's'}).`,
                            `連接成功（v${health.version || '?'}，${health.backups ?? 0} 個備份）。`
                        ), 'ok');
                } catch (error) {
                    this._setBackendStatus(this._backendError(error), 'error');
                }
            },

            async backupToBackend() {
                this._setBackendStatus(this._backendText('Backing up…', '正在備份…'));
                try {
                    const result = await FuelMateBackendSync.backupToBackend();
                    this._setBackendStatus(
                        this._backendText(
                            `Backed up ${result.vehiclesCount} vehicle${result.vehiclesCount === 1 ? '' : 's'} / ${result.logsCount} logs.`,
                            `備份成功：${result.vehiclesCount} 部車 / ${result.logsCount} 筆記錄。`
                        ), 'ok');
                    this.render();
                } catch (error) {
                    this._setBackendStatus(this._backendError(error), 'error');
                }
            },

            async restoreFromBackend() {
                this._setBackendStatus(this._backendText('Fetching the latest backup…', '正在下載最新備份…'));
                try {
                    const shown = await FuelMateBackendSync.restoreFromBackend();
                    if (!shown) this._setBackendStatus(this._backendText('The latest backup is invalid.', '最新備份無效。'), 'error');
                } catch (error) {
                    this._setBackendStatus(this._backendError(error), 'error');
                }
            },

            async clearBackendToken() {
                FuelMateBackendSync.clearToken();
                this.render();
            }
});
