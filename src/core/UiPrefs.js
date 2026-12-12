import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

class UiPrefs {
    constructor() {
        this._prefs = {};
    }

    _root(workspaceRoot) {
        const fallback = process.env.AGENT_WORKSPACE_ROOT
            || (process.platform === 'win32' ? 'D:\\SandBox Aether' : './workspace');
        return path.resolve(workspaceRoot || fallback);
    }

    _file(workspaceRoot) {
        return path.join(this._root(workspaceRoot), 'ui-prefs.json');
    }

    _clean(value) {
        if (Array.isArray(value)) return value.map(item => this._clean(item));
        if (value && typeof value === 'object') {
            const clean = {};
            for (const [key, item] of Object.entries(value)) {
                if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
                clean[key] = this._clean(item);
            }
            return clean;
        }
        return value;
    }

    load(workspaceRoot) {
        const file = this._file(workspaceRoot);
        let parsed = {};
        try {
            const content = fs.readFileSync(file, 'utf8');
            parsed = JSON.parse(content);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('ui-prefs.json debe contener un objeto JSON');
            }
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        this._prefs = this._clean(parsed);
        return this.get();
    }

    save(patch, workspaceRoot) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new TypeError('ui preferences deben ser un objeto');
        }
        const file = this._file(workspaceRoot);
        const current = this.load(workspaceRoot);
        this._prefs = { ...current, ...this._clean(patch) };

        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(this._prefs, null, 2), 'utf8');
        fs.renameSync(temp, file);
        return this.get();
    }

    get() {
        return JSON.parse(JSON.stringify(this._prefs));
    }
}

export const uiPrefs = new UiPrefs();
