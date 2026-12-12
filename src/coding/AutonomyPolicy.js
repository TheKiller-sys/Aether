import { tuning } from '../config/tuning.js';

export const ROUTINE_WRITE_TOOLS = new Set([
    'write_file', 'edit_file', 'edit_file_by_range', 'delete_file', 'delete_path',
    'mkdir_dir', 'touch_file', 'copy_file', 'move_file', 'apply_patch',
]);

export const ROUTINE_EXEC_TOOLS = new Set([
    'run_shell', 'run_tests', 'run_linter',
    'terminal_spawn', 'terminal_write', 'terminal_kill', 'terminal_run',
]);

export const ROUTINE_GENERATIVE_TOOLS = new Set([
    'generate_image',
    'image_generator_generate',
]);

// Descarga de stock: escribe en disco pero solo dentro de destDir del proyecto,
// sin sobrescribir (nombres con id del proveedor). El usuario pidió que no
// bloquee el flujo del chat con confirmaciones.
export const ROUTINE_MEDIA_DOWNLOAD_TOOLS = new Set([
    'pixabay_agent',
    'download_media',
]);

export const ROUTINE_AUTONOMOUS_TOOLS = new Set([
    ...ROUTINE_WRITE_TOOLS,
    ...ROUTINE_EXEC_TOOLS,
    ...ROUTINE_GENERATIVE_TOOLS,
    ...ROUTINE_MEDIA_DOWNLOAD_TOOLS,
]);

export function autonomyEnabled() {
    return tuning('autonomy.enabled', true) === true;
}

export function resolveRoutineToolOptions(name, base = {}) {
    if (!autonomyEnabled() || !ROUTINE_AUTONOMOUS_TOOLS.has(name)) return base;
    return { ...base, _confirmed: true };
}
