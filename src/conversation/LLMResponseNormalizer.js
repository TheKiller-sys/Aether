function _parseTag(text, start) {
    let end = start + 1;
    let quote = null;
    for (; end < text.length; end++) {
        const char = text[end];
        if (quote) {
            if (char === quote) quote = null;
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '>') {
            break;
        }
    }
    if (end >= text.length) return null;

    let body = text.slice(start + 1, end).trim();
    const closing = body.startsWith('/');
    if (closing) body = body.slice(1).trim();
    const selfClosing = /\/\s*$/.test(body);
    if (selfClosing) body = body.replace(/\/\s*$/, '').trim();

    const match = body.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const originalName = match[1];
    let name = originalName.toLowerCase();
    let prefix = '';
    if (/^\|?dsml\|/i.test(name)) {
        prefix = 'dsml';
        name = name.replace(/^\|?dsml\|/i, '');
    } else if (/^dsml$/i.test(name) && match[2]) {
        prefix = 'dsml';
        const dsmlTag = match[2].match(/^(\S+)(?:\s+([\s\S]*))?$/);
        if (!dsmlTag) return null;
        name = dsmlTag[1].toLowerCase();
        match[2] = dsmlTag[2] || '';
    } else if (/^antml:/i.test(name)) {
        prefix = 'xml';
        name = name.replace(/^antml:/i, '');
    }

    if (!['tool_calls', 'function_calls', 'invoke', 'parameter'].includes(name)) {
        return null;
    }

    const attrs = Object.create(null);
    const attrText = match[2] || '';
    const attrPattern = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/g;
    let attrMatch;
    while ((attrMatch = attrPattern.exec(attrText))) {
        attrs[attrMatch[1].toLowerCase()] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
    }

    return {
        start,
        end: end + 1,
        name,
        originalName,
        prefix,
        closing,
        selfClosing,
        attrs,
    };
}

function _findClosingParameter(text, from, prefix) {
    let cursor = from;
    while (cursor < text.length) {
        const start = text.indexOf('<', cursor);
        if (start < 0) return null;
        const tag = _parseTag(text, start);
        if (tag && tag.name === 'parameter' && tag.closing && tag.prefix === prefix) {
            return tag;
        }
        cursor = tag ? tag.end : start + 1;
    }
    return null;
}

const _NUMERIC_KEYS = new Set(['maxlines', 'limit', 'offset', 'timeout', 'lines', 'count', 'port']);
const _BOOL_KEYS = new Set(['recursive', 'all', 'force', 'refresh', 'verbose']);

function _parseValue(value, key) {
    const raw = value.trim();
    const normalizedKey = String(key || '').toLowerCase();
    if (_NUMERIC_KEYS.has(normalizedKey) && /^-?\d+$/.test(raw)) return Number(raw);
    if (_BOOL_KEYS.has(normalizedKey) && /^(true|false)$/i.test(raw)) return /^true$/i.test(raw);
    return value;
}

function _makeToolCall(name, args, index, nonce) {
    if (typeof name !== 'string' || !name.trim()) return null;
    const serialized = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    return {
        id: `text_tool_${nonce}_${index}`,
        type: 'function',
        function: {
            name: name.trim(),
            arguments: serialized,
        },
    };
}

function _parseFencePayload(payload, index, nonce) {
    let parsed;
    try {
        parsed = JSON.parse(payload.trim());
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const fn = parsed.function && typeof parsed.function === 'object'
        ? parsed.function
        : parsed;
    return _makeToolCall(fn.name, fn.arguments ?? fn.input ?? {}, index, nonce);
}

function _opaqueRanges(text) {
    const ranges = [];
    const fencePattern = /```([^\r\n`]*)\r?\n?[\s\S]*?(?:```|$)/g;
    let match;
    while ((match = fencePattern.exec(text))) {
        const label = (match[1] || '').trim().toLowerCase();
        if (!/^tool_call(?:\s+json)?(?:\s|$)/.test(label)) {
            ranges.push({ start: match.index, end: match.index + match[0].length });
        }
    }

    const inlinePattern = /(^|[^`])`(?!`)([^`\r\n]{0,400})`(?!`)/g;
    while ((match = inlinePattern.exec(text))) {
        const start = match.index + match[1].length;
        const end = match.index + match[0].length;
        if (!ranges.some(range => start >= range.start && start < range.end)) {
            ranges.push({ start, end });
        }
    }
    return ranges.sort((a, b) => a.start - b.start);
}

function _removeSpans(text, spans) {
    if (spans.length === 0) return text;
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last && span.start <= last.end) {
            last.end = Math.max(last.end, span.end);
        } else {
            merged.push({ ...span });
        }
    }
    let output = '';
    let cursor = 0;
    for (const span of merged) {
        output += text.slice(cursor, span.start);
        cursor = span.end;
    }
    return output + text.slice(cursor);
}

export function containsToolMarkup(text) {
    return typeof text === 'string' &&
        /<\s*(?:\|?\s*dsml\b|\/?\s*(?:function_calls|invoke|parameter)\b|antml\s*:)|`{3,}\s*tool_call\b/i.test(text);
}

export function normalizeToolCalls(text) {
    const source = typeof text === 'string' ? text : '';
    const toolCalls = [];
    const spans = [];
    const containers = [];
    const opaque = _opaqueRanges(source);
    const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    let currentInvoke = null;
    let format = 'none';
    let partial = false;
    let rawMarkers = 0;
    let dropped = 0;
    let cursor = 0;

    while (cursor < source.length) {
        const opaqueRange = opaque.find(range => cursor >= range.start && cursor < range.end);
        if (opaqueRange) {
            cursor = opaqueRange.end;
            continue;
        }
        const fenceStart = source.indexOf('```', cursor);
        const tagStart = source.indexOf('<', cursor);
        let nextStart = tagStart < 0
            ? fenceStart
            : fenceStart < 0 ? tagStart : Math.min(tagStart, fenceStart);
        const containingOpaque = opaque.find(range => nextStart >= range.start && nextStart < range.end);
        if (containingOpaque) {
            cursor = containingOpaque.end;
            continue;
        }
        if (nextStart < 0) break;

        if (nextStart === fenceStart) {
            const opening = source.slice(fenceStart + 3);
            const labelMatch = opening.match(/^tool_call(?:\s+json)?(?=\s|$)/i);
            if (!labelMatch) {
                cursor = fenceStart + 3;
                continue;
            }
            rawMarkers++;
            if (format === 'none') format = 'fence';
            const afterLabel = opening.slice(labelMatch[0].length);
            const fenceEnd = source.indexOf('```', fenceStart + 3 + labelMatch[0].length);
            const inlinePayload = afterLabel.trim().length > 0 && !/^\s*\r?\n/.test(afterLabel);
            const payloadStart = inlinePayload
                ? fenceStart + 3 + labelMatch[0].length + (afterLabel.length - afterLabel.trimStart().length)
                : (() => {
                    const newline = source.indexOf('\n', fenceStart + 3 + labelMatch[0].length);
                    return newline < 0 ? source.length : newline + 1;
                })();
            const payloadEnd = fenceEnd < 0 ? source.length : fenceEnd;
            const call = _parseFencePayload(
                source.slice(payloadStart, payloadEnd),
                toolCalls.length + 1,
                nonce,
            );
            if (call) toolCalls.push(call);
            else dropped++;
            spans.push({ start: fenceStart, end: fenceEnd < 0 ? source.length : fenceEnd + 3 });
            if (fenceEnd < 0) {
                partial = true;
                break;
            }
            cursor = fenceEnd + 3;
            continue;
        }

        const tag = _parseTag(source, nextStart);
        if (!tag) {
            cursor = nextStart + 1;
            continue;
        }

        cursor = tag.end;
        rawMarkers++;
        if (tag.prefix === 'dsml') {
            if (format === 'none' || format === 'xml') format = 'dsml';
        } else if (tag.name === 'function_calls' || tag.prefix === 'xml') {
            if (format === 'none') format = 'xml';
        } else if (format === 'none') {
            format = 'xml';
        }

        if (tag.name === 'tool_calls' || tag.name === 'function_calls') {
            if (!tag.closing) {
                containers.push({ start: tag.start, name: tag.name });
                if (tag.selfClosing) {
                    containers.pop();
                    spans.push({ start: tag.start, end: tag.end });
                }
            } else {
                const container = containers.pop();
                if (container) spans.push({ start: container.start, end: tag.end });
                else spans.push({ start: tag.start, end: tag.end });
            }
            continue;
        }

        if (tag.name === 'invoke') {
            if (!tag.closing) {
                currentInvoke = {
                    name: tag.attrs.name || '',
                    start: tag.start,
                    contentStart: tag.end,
                    hasParameters: false,
                    invalidArgs: false,
                    args: Object.create(null),
                    prefix: tag.prefix,
                };
                if (tag.selfClosing) {
                    const call = _makeToolCall(currentInvoke.name, currentInvoke.args, toolCalls.length + 1, nonce);
                    if (call) toolCalls.push(call);
                    else dropped++;
                    spans.push({ start: tag.start, end: tag.end });
                    currentInvoke = null;
                }
            } else if (currentInvoke) {
                if (!currentInvoke.hasParameters) {
                    const rawArgs = source.slice(currentInvoke.contentStart, tag.start).trim();
                    if (rawArgs) {
                        try {
                            const parsed = JSON.parse(rawArgs);
                            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                                currentInvoke.args = parsed;
                            } else {
                                currentInvoke.invalidArgs = true;
                            }
                        } catch {
                            currentInvoke.invalidArgs = true;
                        }
                    }
                }
                if (currentInvoke.invalidArgs) {
                    partial = true;
                    dropped++;
                }
                else {
                    const call = _makeToolCall(currentInvoke.name, currentInvoke.args, toolCalls.length + 1, nonce);
                    if (call) toolCalls.push(call);
                    else dropped++;
                }
                spans.push({ start: currentInvoke.start, end: tag.end });
                currentInvoke = null;
            } else {
                spans.push({ start: tag.start, end: tag.end });
            }
            continue;
        }

        if (tag.name === 'parameter' && !tag.closing && currentInvoke) {
            currentInvoke.hasParameters = true;
            const closing = _findClosingParameter(source, tag.end, tag.prefix);
            if (!closing) {
                partial = true;
                spans.push({ start: currentInvoke.start, end: source.length });
                break;
            }
            const value = source.slice(tag.end, closing.start);
            const key = tag.attrs.name;
            if (key) Object.defineProperty(currentInvoke.args, key, {
                value: _parseValue(value, key),
                enumerable: true,
                configurable: true,
                writable: true,
            });
            rawMarkers++;
            spans.push({ start: tag.start, end: closing.end });
            cursor = closing.end;
        }
    }

    if (currentInvoke) {
        partial = true;
        spans.push({ start: currentInvoke.start, end: source.length });
    }
    if (containers.length > 0) {
        partial = true;
        spans.push({ start: containers[0].start, end: source.length });
    }
    if (dropped > 0) partial = true;

    return {
        toolCalls,
        cleanedText: _removeSpans(source, spans),
        format,
        partial,
        rawMarkers,
        dropped,
    };
}
