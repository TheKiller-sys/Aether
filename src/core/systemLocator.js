// Sin imports: rompe el ciclo AgentCore ↔ ChatSessionManager.
let _core = null;

export function setSystemCore(core) {
    _core = core;
}

export function getSystemCore() {
    if (!_core) throw new Error('systemLocator: systemCore no registrado todavía');
    return _core;
}
