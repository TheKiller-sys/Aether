const PREFIX = '[tools]';

export function toolLog(level, message) {
    const line = `${PREFIX} ${message}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
}
