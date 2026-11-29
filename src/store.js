// --- INDEXEDDB STORE ---
        const store = {
            db: null,
            dbName: 'FuelMateDB',
            currentSchemaVersion: 2,
            defaultSettings: { currency: '$', units: 'metric', pressureUnit: 'kPa', language: 'en', appearance: 'apple-fluid-system', maintenanceDist: 'none', maintenanceTime: 'none', tireReplaceDist: 40000, tireReplaceYears: 4, nativeNotificationsEnabled: false, nativeNotificationNotifiedIds: [], reminders: {}, reminderCenter: { snoozedUntil: {}, done: {} }, aiInvoiceEnabled: false, aiProvider: 'openai', aiModel: 'gpt-4.1-mini', aiEndpoint: '', aiRememberKey: false, backendAutoBackup: true, lastBackupDate: null, activeVehicleId: null },
            data: { vehicles: [], logs: [], settings: { currency: '$', units: 'metric', pressureUnit: 'kPa', language: 'en', appearance: 'apple-fluid-system', maintenanceDist: 'none', maintenanceTime: 'none', tireReplaceDist: 40000, tireReplaceYears: 4, nativeNotificationsEnabled: false, nativeNotificationNotifiedIds: [], reminders: {}, reminderCenter: { snoozedUntil: {}, done: {} }, aiInvoiceEnabled: false, aiProvider: 'openai', aiModel: 'gpt-4.1-mini', aiEndpoint: '', aiRememberKey: false, lastBackupDate: null, activeVehicleId: null } },
            pageFilters: {
                dashboard: { mode: 'month', value: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}` },
                fuel: { mode: 'year', value: new Date().getFullYear().toString() },
                maintenance: { mode: 'year', value: new Date().getFullYear().toString() },
                parking: { mode: 'year', value: new Date().getFullYear().toString() },
                analytics: { mode: 'year', value: new Date().getFullYear().toString() },
                maintenanceSearch: '',
                maintenanceTypes: [],
                maintenanceView: 'all',
                fuelSearch: '',
                parkingSearch: '',
                analyticsSearch: '',
                fuelFrom: '',
                fuelTo: '',
                parkingFrom: '',
                parkingTo: '',
                maintenanceFrom: '',
                maintenanceTo: '',
                analyticsFrom: '',
                analyticsTo: '',
                fuelFlags: { full: false, partial: false },
                parkingFlags: { withLocation: false, withNotes: false },
                remindersTab: 'active',
                remindersVehicleScope: 'all',
                remindersCategory: 'all',
                remindersUrgency: 'all',
                reminderSelectionMode: false,
                reminderSelection: []
            },
            pageLimits: { fuel: 100, maintenance: 100, parking: 100 },
            _logsVersion: 0,
            _cache: {
                logsSorted: new Map(),
                logSearchText: new Map(),
                filtered: new Map()
            },
            _bulkImporting: false,

            _invalidateLogsCache() {
                globalThis.FuelMateNativeNotifications?.requestSync();
                this._logsVersion += 1;
                this._cache.logsSorted.clear();
                this._cache.logSearchText.clear();
                this._cache.filtered.clear();
            },

            _getCachedFiltered(key, compute) {
                const fullKey = `${this._logsVersion}|${this.data.settings.activeVehicleId || 'none'}|${key}`;
                const cached = this._cache.filtered.get(fullKey);
                if (cached) return cached;
                const value = compute();
                this._cache.filtered.set(fullKey, value);
                return value;
            },

            getLogSearchText(log) {
                if (!log || !log.id) return '';
                const cached = this._cache.logSearchText.get(log.id);
                if (cached) return cached;
                const text = `${log.location || ''}\n${log.notes || ''}`.toLowerCase();
                this._cache.logSearchText.set(log.id, text);
                return text;
            },

            async init() {
                return new Promise((resolve, reject) => {
                    const request = indexedDB.open(this.dbName, 1);
                    request.onupgradeneeded = (event) => {
                        const db = event.target.result;
                        if (!db.objectStoreNames.contains('vehicles')) db.createObjectStore('vehicles', { keyPath: 'id' });
                        if (!db.objectStoreNames.contains('logs')) {
                            const logsStore = db.createObjectStore('logs', { keyPath: 'id' });
                            logsStore.createIndex('vehicleId', 'vehicleId', { unique: false });
                            logsStore.createIndex('type', 'type', { unique: false });
                        }
                        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'id' });
                    };
                    request.onsuccess = async (event) => {
                        this.db = event.target.result;
                        this.db.onversionchange = () => this.db.close();
                        try {
                            await this.migrateFromLocalStorage();
                            await this.loadAllData();
                            resolve();
                        } catch (error) {
                            this.db.close();
                            reject(error);
                        }
                    };
                    request.onblocked = () => reject(new Error('Database blocked: close other FuelMate tabs and retry.'));
                    request.onerror = (e) => reject(e);
                });
            },

            async runTransaction(storeName, mode, callback) {
                return new Promise((resolve, reject) => {
                    const tx = this.db.transaction(storeName, mode);
                    const store = tx.objectStore(storeName);
                    let request;
                    let result;
                    try {
                        request = callback(store, tx);
                    } catch (err) {
                        reject(err);
                        return;
                    }
                    if (request) {
                        request.onsuccess = () => { result = request.result; };
                        request.onerror = () => reject(request.error);
                    }
                    tx.oncomplete = () => resolve(result);
                    tx.onerror = () => reject(tx.error || new Error('Transaction failed'));
                    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
                });
            },

            async clearAllData() {
                return new Promise((resolve, reject) => {
                    const tx = this.db.transaction(['vehicles', 'logs', 'settings'], 'readwrite');
                    tx.objectStore('vehicles').clear();
                    tx.objectStore('logs').clear();
                    tx.objectStore('settings').clear();
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error || new Error('Clear failed'));
                    tx.onabort = () => reject(tx.error || new Error('Clear aborted'));
                });
            },

            async migrateFromLocalStorage() {
                const oldData = localStorage.getItem('fuelmate_data');
                if (oldData) {
                    try {
                        const parsed = JSON.parse(oldData);
                        await this.importData(parsed);
                        localStorage.removeItem('fuelmate_data');
                        console.log('Migrated from LocalStorage to IndexedDB');
                    } catch(e) { console.error('Migration failed', e); }
                }
            },

            async loadAllData() {
                this.data.vehicles = await this.runTransaction('vehicles', 'readonly', s => s.getAll());
                this.data.logs = await this.runTransaction('logs', 'readonly', s => s.getAll());
                const settings = await this.runTransaction('settings', 'readonly', s => s.get('global'));
                if (settings) this.data.settings = { ...this.data.settings, ...settings };
                if (!['apple-fluid-light', 'apple-fluid-dark', 'apple-fluid-system', 'ios-native-light', 'ios-native-dark', 'ios-native-system', 'ios-glass-light', 'ios-glass-dark', 'ios-glass-system'].includes(this.data.settings.appearance)) {
                    this.data.settings.appearance = 'apple-fluid-system';
                }
                if (!['openai', 'gemini', 'groq', 'deepseek', 'openrouter', 'nvidia', 'compatible'].includes(this.data.settings.aiProvider)) this.data.settings.aiProvider = 'openai';
                this.data.settings.aiInvoiceEnabled = this.data.settings.aiInvoiceEnabled === true;
                this.data.settings.aiRememberKey = this.data.settings.aiRememberKey === true;

                // Ensure default settings
                if (!this.data.settings.activeVehicleId && this.data.vehicles.length > 0) {
                    this.data.settings.activeVehicleId = this.data.vehicles[0].id;
                }
                this._invalidateLogsCache();
                await this.migrateSchemaIfNeeded();
            },

            async migrateSchemaIfNeeded() {
                const raw = parseInt(this.data.settings.schemaVersion, 10);
                let schemaVersion = Number.isFinite(raw) ? raw : 1;
                let changedSettings = false;
                let updatedLogs = [];

                if (!this.data.settings.schemaVersion) {
                    this.data.settings.schemaVersion = schemaVersion;
                    changedSettings = true;
                }

                while (schemaVersion < this.currentSchemaVersion) {
                    if (schemaVersion === 1) {
                        if (!this.data.settings.pressureUnit) {
                            this.data.settings.pressureUnit = (this.data.settings.units === 'imperial') ? 'psi' : 'kPa';
                            changedSettings = true;
                        }
                        for (const log of this.data.logs) {
                            if (log && log.type === 'tire_replace' && (log.tirePressureKpa === undefined || log.tirePressureKpa === null || log.tirePressureKpa === '') && log.tirePressure !== undefined && log.tirePressure !== null && log.tirePressure !== '') {
                                const kpa = utils.pressureToKpa(log.tirePressure, 'psi');
                                if (kpa !== null) {
                                    log.tirePressureKpa = kpa.toFixed(1);
                                    updatedLogs.push(log);
                                }
                            }
                        }
                        schemaVersion = 2;
                        continue;
                    }
                    schemaVersion = this.currentSchemaVersion;
                }

                if (schemaVersion !== parseInt(this.data.settings.schemaVersion, 10)) {
                    this.data.settings.schemaVersion = schemaVersion;
                    changedSettings = true;
                }

                if (updatedLogs.length) {
                    await new Promise((resolve, reject) => {
                        const tx = this.db.transaction('logs', 'readwrite');
                        const s = tx.objectStore('logs');
                        for (const l of updatedLogs) s.put(l);
                        tx.oncomplete = () => resolve();
                        tx.onerror = () => reject(tx.error || new Error('Migration log update failed'));
                        tx.onabort = () => reject(tx.error || new Error('Migration log update aborted'));
                    });
                    this._invalidateLogsCache();
                }

                if (changedSettings) {
                    await this.saveData();
                }
            },

            async saveData(options = {}) {
                await this.runTransaction('settings', 'readwrite', s => s.put({ id: 'global', ...this.data.settings }));
                if (options.nativeNotifications !== false) globalThis.FuelMateNativeNotifications?.requestSync();
            },

            changeDistanceUnits(units) {
                const operation = this._logWriteQueue.then(() => this._changeDistanceUnits(units));
                this._logWriteQueue = operation.catch(() => {});
                return operation;
            },

            async _changeDistanceUnits(units) {
                if (!['metric', 'imperial'].includes(units)) throw new Error('Invalid distance units');
                const previous = this.data.settings.units === 'imperial' ? 'imperial' : 'metric';
                if (previous === units) return;
                const factor = units === 'imperial' ? 0.621371192237334 : 1 / 0.621371192237334;
                const convert = (value) => {
                    if (value === '' || value === null || value === undefined || value === 'none') return value;
                    const number = typeof value === 'number' ? value : Number(value);
                    if (!Number.isFinite(number)) return value;
                    const result = Math.round(number * factor * 1000) / 1000;
                    return typeof value === 'string' ? String(result) : result;
                };
                const nextVehicles = this.data.vehicles.map(vehicle => ({
                    ...vehicle,
                    currentOdometer: convert(vehicle.currentOdometer),
                    maintenanceBaselineOdometer: convert(vehicle.maintenanceBaselineOdometer),
                    pendingFuelGapOdometer: convert(vehicle.pendingFuelGapOdometer),
                    maintenanceDist: convert(vehicle.maintenanceDist),
                    tireReplaceDist: convert(vehicle.tireReplaceDist),
                }));
                const nextLogs = this.data.logs.map(log => ({
                    ...log,
                    odometer: convert(log.odometer),
                    ...(log.type === 'trip' ? { startOdometer: convert(log.startOdometer) } : {}),
                    tireRemainingDist: convert(log.tireRemainingDist),
                    ...(log.tireDetails && typeof log.tireDetails === 'object' && !Array.isArray(log.tireDetails)
                        ? { tireDetails: Object.fromEntries(Object.entries(log.tireDetails).map(([position, details]) => [position,
                            details && typeof details === 'object' && !Array.isArray(details)
                                ? { ...details, tireRemainingDist: convert(details.tireRemainingDist) }
                                : details,
                        ])) } : {}),
                }));
                const nextSettings = {
                    ...this.data.settings,
                    units,
                    maintenanceDist: convert(this.data.settings.maintenanceDist),
                    tireReplaceDist: convert(this.data.settings.tireReplaceDist),
                };
                await new Promise((resolve, reject) => {
                    const tx = this.db.transaction(['vehicles', 'logs', 'settings'], 'readwrite');
                    nextVehicles.forEach(vehicle => tx.objectStore('vehicles').put(vehicle));
                    nextLogs.forEach(log => tx.objectStore('logs').put(log));
                    tx.objectStore('settings').put({ id: 'global', ...nextSettings });
                    tx.oncomplete = resolve;
                    tx.onerror = () => reject(tx.error || new Error('Unit conversion failed'));
                    tx.onabort = () => reject(tx.error || new Error('Unit conversion aborted'));
                });
                this.data.vehicles = nextVehicles;
                this.data.logs = nextLogs;
                this.data.settings = nextSettings;
                this._invalidateLogsCache();
            },

            async addVehicle(vehicle) {
                const shouldActivate = !this.data.settings.activeVehicleId;
                const nextSettings = shouldActivate ? { ...this.data.settings, activeVehicleId: vehicle.id } : this.data.settings;
                await new Promise((resolve, reject) => {
                    const tx = this.db.transaction(['vehicles', 'settings'], 'readwrite');
                    tx.objectStore('vehicles').put(vehicle);
                    if (shouldActivate) tx.objectStore('settings').put({ id: 'global', ...nextSettings });
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error || new Error('Add vehicle failed'));
                    tx.onabort = () => reject(tx.error || new Error('Add vehicle aborted'));
                });
                this.data.vehicles.push(vehicle);
                if (shouldActivate) this.data.settings = nextSettings;
                globalThis.FuelMateNativeNotifications?.requestSync();
            },

            async updateVehicle(vehicle) {
                const idx = this.data.vehicles.findIndex(v => v.id === vehicle.id);
                if (idx !== -1) {
                    await this.runTransaction('vehicles', 'readwrite', s => s.put(vehicle));
                    this.data.vehicles[idx] = vehicle;
                    globalThis.FuelMateNativeNotifications?.requestSync();
                }
            },

            async deleteVehicle(id) {
                const nextVehicles = this.data.vehicles.filter(v => v.id !== id);
                const nextLogs = this.data.logs.filter(l => l.vehicleId !== id);
                const nextSettings = this.data.settings.activeVehicleId === id
                    ? { ...this.data.settings, activeVehicleId: nextVehicles[0]?.id || null }
                    : this.data.settings;
                await new Promise((resolve, reject) => {
                    const tx = this.db.transaction(['vehicles', 'logs', 'settings'], 'readwrite');
                    tx.objectStore('vehicles').delete(id);
                    tx.objectStore('settings').put({ id: 'global', ...nextSettings });
                    const idx = tx.objectStore('logs').index('vehicleId');
                    const req = idx.openCursor(IDBKeyRange.only(id));
                    req.onsuccess = (event) => {
                        const cursor = event.target.result;
                        if (cursor) { cursor.delete(); cursor.continue(); }
                    };
                    req.onerror = () => reject(req.error || new Error('Delete vehicle logs failed'));
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error || new Error('Delete vehicle failed'));
                    tx.onabort = () => reject(tx.error || new Error('Delete vehicle aborted'));
                });
                this.data.vehicles = nextVehicles;
                this.data.logs = nextLogs;
                this.data.settings = nextSettings;
                this._invalidateLogsCache();
            },

            fuelWriteSnapshot(vehicleId = this.data.settings.activeVehicleId) {
                return { vehicleId, signature: this.fuelSnapshotSignature(this.data.logs.filter(l => l.vehicleId === vehicleId), this.data.vehicles.find(v => v.id === vehicleId), this.data.settings.units) };
            },

            fuelSnapshotSignature(logs, vehicle, units) {
                return JSON.stringify([logs.slice().sort((a,b) => String(a.id).localeCompare(String(b.id))), vehicle || null, units]);
            },

            verifyFuelSnapshot(tx, expected, write, reject) {
                const records = tx.objectStore('logs').index('vehicleId').getAll(expected.vehicleId);
                const vehicle = tx.objectStore('vehicles').get(expected.vehicleId);
                const settings = tx.objectStore('settings').get('global');
                settings.onsuccess = () => {
                    const actual = this.fuelSnapshotSignature(records.result, vehicle.result, settings.result?.units || this.data.settings.units);
                    if (actual !== expected.signature || this.fuelWriteSnapshot(expected.vehicleId).signature !== expected.signature) {
                        reject(new Error('fuel_stale')); tx.abort();
                    } else write();
                };
            },

            async addLog(log, expected) {
                await this.commitLogChange(log, null, { expected });
            },

            _logWriteQueue: Promise.resolve(),

            commitLogChange(log, previous, options = {}) {
                const operation = this._logWriteQueue.then(() => this._commitLogChange(log, previous, options));
                this._logWriteQueue = operation.catch(() => {});
                return operation;
            },

            async _commitLogChange(log, previous, options = {}) {
                const id = log?.id || previous?.id;
                const nextLogs = this.data.logs.filter(item => item.id !== id);
                const vehicle = this.data.vehicles.find(v => v.id === (log?.vehicleId || previous?.vehicleId));
                const pending = vehicle?.pendingFuelGapOdometer;
                const consumesGap = log?.type === 'fuel' && pending != null && Number(log.odometer) >= Number(pending);
                if (consumesGap) log = { ...log, missedFuel: true };
                if (log) nextLogs.push(log);
                let following = null;
                if (!log && previous?.type === 'fuel' && (options.preserveGap || previous.missedFuel)) {
                    following = nextLogs.filter(item => item.vehicleId === previous.vehicleId && item.type === 'fuel' && Number(item.odometer) >= Number(previous.odometer))
                        .sort((a,b) => Number(a.odometer) - Number(b.odometer) || String(a.id).localeCompare(String(b.id)))[0];
                    if (following) {
                        following = { ...following, missedFuel: true };
                        nextLogs[nextLogs.findIndex(item => item.id === following.id)] = following;
                    }
                }
                const deferredGap = !log && previous?.type === 'fuel' && (options.preserveGap || previous.missedFuel) && !following;
                const affected = new Set([log?.vehicleId, previous?.vehicleId]);
                const nextVehicles = this.data.vehicles.map(vehicle => {
                    if (!affected.has(vehicle.id)) return vehicle;
                    const max = nextLogs.filter(item => item.vehicleId === vehicle.id)
                        .reduce((value, item) => Math.max(value, parseFloat(item.odometer) || 0), 0);
                    const current = parseFloat(vehicle.currentOdometer) || 0;
                    const derived = !options.preserveGap && previous?.vehicleId === vehicle.id && current === this.getVehicleMaxLogOdometer(vehicle.id);
                    let updated = max > current || (derived && max < current) ? { ...vehicle, currentOdometer: max } : vehicle;
                    if (consumesGap && vehicle.id === log.vehicleId) { updated = { ...updated }; delete updated.pendingFuelGapOdometer; }
                    if (deferredGap && vehicle.id === previous.vehicleId) updated = { ...updated, pendingFuelGapOdometer: Math.min(Number(previous.odometer), Number(vehicle.pendingFuelGapOdometer ?? previous.odometer)) };
                    return updated;
                });
                await new Promise((resolve, reject) => {
                    const tx = this.db.transaction(options.expected ? ['logs', 'vehicles', 'settings'] : ['logs', 'vehicles'], 'readwrite');
                    tx.oncomplete = resolve;
                    tx.onerror = () => reject(tx.error || new Error('Log write failed'));
                    tx.onabort = () => reject(tx.error || new Error('Log write aborted'));
                    try {
                        const logs = tx.objectStore('logs');
                        const write = () => {
                            if (log) logs.put(log); else logs.delete(id);
                            if (following) logs.put(following);
                            nextVehicles.forEach((vehicle, index) => {
                                if (vehicle !== this.data.vehicles[index]) tx.objectStore('vehicles').put(vehicle);
                            });
                        };
                        if (!options.expected) write();
                        else this.verifyFuelSnapshot(tx, options.expected, write, reject);
                    } catch (error) {
                        tx.abort();
                        reject(error);
                    }
                });
                this.data.logs = nextLogs;
                this.data.vehicles = nextVehicles;
                if (!this._bulkImporting) this._invalidateLogsCache();
            },

            getVehicleMaxLogOdometer(vehicleId) {
                const values = this.data.logs
                    .filter(l => l.vehicleId === vehicleId)
                    .map(l => parseFloat(l.odometer))
                    .filter(Number.isFinite);
                return values.length ? Math.max(0, ...values) : 0;
            },

            async reconcileVehicleOdometer(vehicleId, previousMax) {
                const vehicle = this.data.vehicles.find(v => v.id === vehicleId);
                if (!vehicle) return;
                const current = parseFloat(vehicle.currentOdometer) || 0;
                const nextMax = this.getVehicleMaxLogOdometer(vehicleId);
                const shouldIncrease = nextMax > current;
                const shouldCorrectDerivedMaximum = Number.isFinite(previousMax) && current === previousMax && nextMax < current;
                if (shouldIncrease || shouldCorrectDerivedMaximum) {
                    await this.updateVehicle({ ...vehicle, currentOdometer: nextMax });
                }
            },

            async updateLog(log, expected) {
                const previous = this.data.logs.find(l => l.id === log.id);
                if (previous) await this.commitLogChange(log, previous, { expected });
            },

            async deleteLog(id, preserveGap = false, expected) {
                const previous = this.data.logs.find(l => l.id === id);
                if (previous) {
                    const before = previous.type === 'fuel' ? this.fuelWriteSnapshot(previous.vehicleId) : null;
                    await this.commitLogChange(null, previous, { preserveGap, expected });
                    if (before) {
                        this._fuelUndo = { before, after: this.fuelWriteSnapshot(previous.vehicleId), deleted: previous };
                        try { sessionStorage.setItem('fuelmate_fuel_undo', JSON.stringify(this._fuelUndo)); } catch (_) {}
                    }
                }
            },

            getFuelUndo(vehicleId = this.data.settings.activeVehicleId) {
                try { if (!this._fuelUndo) this._fuelUndo = JSON.parse(sessionStorage.getItem('fuelmate_fuel_undo') || 'null'); } catch (_) {}
                return this._fuelUndo?.before?.vehicleId === vehicleId ? this._fuelUndo : null;
            },

            undoFuelDeletion() {
                const operation = this._logWriteQueue.then(async () => {
                    const undo = this.getFuelUndo();
                    if (!undo) return;
                    const [oldLogs, oldVehicle] = JSON.parse(undo.before.signature);
                    await new Promise((resolve, reject) => {
                        const tx = this.db.transaction(['logs', 'vehicles', 'settings'], 'readwrite');
                        tx.oncomplete = resolve;
                        tx.onerror = () => reject(tx.error || new Error('Undo failed'));
                        tx.onabort = () => reject(tx.error || new Error('Undo aborted'));
                        this.verifyFuelSnapshot(tx, undo.after, () => {
                            const logs = tx.objectStore('logs');
                            for (const log of this.data.logs.filter(l => l.vehicleId === undo.before.vehicleId)) logs.delete(log.id);
                            for (const log of oldLogs) logs.put(log);
                            tx.objectStore('vehicles').put(oldVehicle);
                        }, reject);
                    });
                    this.data.logs = [...this.data.logs.filter(l => l.vehicleId !== undo.before.vehicleId), ...oldLogs];
                    this.data.vehicles = this.data.vehicles.map(v => v.id === oldVehicle.id ? oldVehicle : v);
                    this._fuelUndo = null;
                    try { sessionStorage.removeItem('fuelmate_fuel_undo'); } catch (_) {}
                    this._invalidateLogsCache();
                });
                this._logWriteQueue = operation.catch(() => {});
                return operation;
            },

            async clearVehicleLogs(vehicleId) {
                await new Promise((resolve, reject) => {
                    const tx = this.db.transaction('logs', 'readwrite');
                    const idx = tx.objectStore('logs').index('vehicleId');
                    const req = idx.openCursor(IDBKeyRange.only(vehicleId));
                    req.onsuccess = (e) => {
                        const cursor = e.target.result;
                        if (cursor) { cursor.delete(); cursor.continue(); }
                    };
                    req.onerror = () => reject(req.error || new Error('Clear vehicle logs failed'));
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error || new Error('Clear vehicle logs failed'));
                    tx.onabort = () => reject(tx.error || new Error('Clear vehicle logs aborted'));
                });
                this.data.logs = this.data.logs.filter(l => l.vehicleId !== vehicleId);
                if (!this._bulkImporting) this._invalidateLogsCache();
            },

            async importData(importedData, options = {}) {
                const { overwrite = false } = options;
                this._bulkImporting = true;
                try {
                    const incomingVehicles = Array.isArray(importedData.vehicles) ? importedData.vehicles : [];
                    const incomingLogs = Array.isArray(importedData.logs) ? importedData.logs : [];
                    const mergeById = (current, incoming) => {
                        const merged = new Map(current.map(item => [item.id, item]));
                        for (const item of incoming) merged.set(item.id, item);
                        return Array.from(merged.values());
                    };
                    const nextVehicles = overwrite ? [...incomingVehicles] : mergeById(this.data.vehicles, incomingVehicles);
                    const nextLogs = overwrite ? [...incomingLogs] : mergeById(this.data.logs, incomingLogs);
                    const settingsBase = overwrite ? this.defaultSettings : this.data.settings;
                    const nextSettings = { ...settingsBase, ...(importedData.settings || {}) };
                    if (!nextSettings.reminders || typeof nextSettings.reminders !== 'object' || Array.isArray(nextSettings.reminders)) {
                        nextSettings.reminders = {};
                    }
                    if (!['apple-fluid-light', 'apple-fluid-dark', 'apple-fluid-system', 'ios-native-light', 'ios-native-dark', 'ios-native-system', 'ios-glass-light', 'ios-glass-dark', 'ios-glass-system'].includes(nextSettings.appearance)) {
                        nextSettings.appearance = 'apple-fluid-system';
                    }
                    if (!['openai', 'gemini', 'groq', 'deepseek', 'openrouter', 'nvidia', 'compatible'].includes(nextSettings.aiProvider)) nextSettings.aiProvider = 'openai';
                    // Imported files must never activate an external request path automatically.
                    nextSettings.aiInvoiceEnabled = false;
                    nextSettings.aiRememberKey = false;
                    delete nextSettings.aiApiKey;
                    if (!nextVehicles.some(v => v.id === nextSettings.activeVehicleId)) {
                        nextSettings.activeVehicleId = nextVehicles[0]?.id || null;
                    }

                    await new Promise((resolve, reject) => {
                        const tx = this.db.transaction(['vehicles', 'logs', 'settings'], 'readwrite');
                        const vehicleStore = tx.objectStore('vehicles');
                        const logStore = tx.objectStore('logs');
                        const settingsStore = tx.objectStore('settings');
                        if (overwrite) {
                            vehicleStore.clear();
                            logStore.clear();
                            settingsStore.clear();
                        }
                        for (const vehicle of incomingVehicles) vehicleStore.put(vehicle);
                        for (const log of incomingLogs) logStore.put(log);
                        settingsStore.put({ id: 'global', ...nextSettings });
                        tx.oncomplete = () => resolve();
                        tx.onerror = () => reject(tx.error || new Error('Import transaction failed'));
                        tx.onabort = () => reject(tx.error || new Error('Import transaction aborted'));
                    });

                    this.data.vehicles = nextVehicles;
                    this.data.logs = nextLogs;
                    this.data.settings = nextSettings;
                    this._invalidateLogsCache();
                } finally {
                    this._bulkImporting = false;
                }
            },

            getActiveVehicle() {
                return this.data.vehicles.find(v => v.id === this.data.settings.activeVehicleId);
            },

            getVehicleLogs(type = null, vehicleId = this.data.settings.activeVehicleId) {
                const key = `${vehicleId || 'none'}|${type || '*'}|${this._logsVersion}`;
                const cached = this._cache.logsSorted.get(key);
                if (cached) return cached;
                let logs = this.data.logs.filter(l => l.vehicleId === vehicleId);
                if (type) logs = logs.filter(l => l.type === type);
                // Newest date first; date-only entries on the same day follow mileage.
                // Missing mileage sorts last and IDs make exact ties stable after reload/import.
                const mileage = log => log.odometer !== null && log.odometer !== undefined && log.odometer !== '' && Number.isFinite(Number(log.odometer)) ? Number(log.odometer) : -1;
                logs = logs.sort((a, b) => (new Date(b.date).getTime() - new Date(a.date).getTime()) || mileage(b) - mileage(a) || String(a.id).localeCompare(String(b.id)));
                this._cache.logsSorted.set(key, logs);
                return logs;
            }
        };
