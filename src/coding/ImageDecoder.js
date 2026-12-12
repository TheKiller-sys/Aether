import path from 'path';
import sharp from 'sharp';
import exifReader from 'exif-reader';
import { tuning } from '../config/tuning.js';
import { readFileSafe } from './sandbox.js';

const MIME_BY_FORMAT = Object.freeze({
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    tiff: 'image/tiff',
});

function _magicFormat(buffer) {
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        return 'png';
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'jpeg';
    }
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF'
        && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return 'gif';
    if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp'
        && /avif|avis/.test(buffer.toString('ascii', 8, Math.min(buffer.length, 40)))) return 'avif';
    if (buffer.length >= 4
        && (buffer.readUInt16BE(0) === 0x4d4d && buffer.readUInt16BE(2) === 42
            || buffer.readUInt16LE(0) === 0x4949 && buffer.readUInt16LE(2) === 42)) {
        return 'tiff';
    }
    return null;
}

function _clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function _hsl([r, g, b]) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    let hue = 0;
    const lightness = (max + min) / 2;
    let saturation = 0;
    if (delta > 0) {
        saturation = delta / (1 - Math.abs(2 * lightness - 1));
        if (max === r) hue = ((g - b) / delta) % 6;
        else if (max === g) hue = (b - r) / delta + 2;
        else hue = (r - g) / delta + 4;
        hue *= 60;
        if (hue < 0) hue += 360;
    }
    return {
        h: Math.round(hue),
        s: Math.round(saturation * 100),
        l: Math.round(lightness * 100),
    };
}

function _rgbColor(rgb, coverage = null) {
    const values = rgb.map(value => Math.round(_clamp(value, 0, 255)));
    return {
        hex: `#${values.map(value => value.toString(16).padStart(2, '0')).join('')}`,
        rgb: { r: values[0], g: values[1], b: values[2] },
        hsl: _hsl(values),
        ...(coverage === null ? {} : { coverage: Number((coverage * 100).toFixed(2)) }),
    };
}

function _luminance(rgb) {
    const linear = value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

function _contrast(a, b) {
    const light = Math.max(_luminance(a), _luminance(b));
    const dark = Math.min(_luminance(a), _luminance(b));
    return (light + 0.05) / (dark + 0.05);
}

function _iccSummary(icc) {
    if (!icc || icc.length < 132) return null;
    const tagCount = Math.min(icc.readUInt32BE(128), Math.floor((icc.length - 132) / 12));
    const descTag = Array.from({ length: tagCount }, (_, index) => {
        const offset = 132 + index * 12;
        return {
            signature: icc.toString('ascii', offset, offset + 4),
            dataOffset: icc.readUInt32BE(offset + 4),
            dataLength: icc.readUInt32BE(offset + 8),
        };
    }).find(tag => tag.signature === 'desc');
    let description = null;
    if (descTag && descTag.dataOffset >= 132
        && descTag.dataOffset + descTag.dataLength <= icc.length
        && descTag.dataLength >= 12) {
        const base = descTag.dataOffset;
        const length = Math.min(icc.readUInt32BE(base + 8), descTag.dataLength - 12);
        description = icc.toString('ascii', base + 12, base + 12 + length)
            .replace(/\0+$/, '') || null;
    }
    return {
        cmm: icc.toString('ascii', 4, 8).trim() || null,
        profileClass: icc.toString('ascii', 12, 16).trim() || null,
        colorSpace: icc.toString('ascii', 16, 20).trim() || null,
        description,
    };
}

function _parseExif(exif) {
    if (!exif) return { data: null, error: null };
    try {
        const parsed = exifReader(exif);
        const gps = parsed.GPSInfo || parsed.gps || null;
        return {
            data: {
                orientation: parsed.Image?.Orientation ?? parsed.orientation ?? null,
                cameraMake: parsed.Image?.Make ?? parsed.make ?? null,
                cameraModel: parsed.Image?.Model ?? parsed.model ?? null,
                dateTime: parsed.Photo?.DateTimeOriginal ?? parsed.Image?.DateTime ?? null,
                gps: gps ? {
                    latitude: gps.GPSLatitude ?? gps.latitude ?? null,
                    longitude: gps.GPSLongitude ?? gps.longitude ?? null,
                    altitude: gps.GPSAltitude ?? gps.altitude ?? null,
                } : null,
            },
            error: null,
        };
    } catch (error) {
        return { data: null, error: String(error.message || error).slice(0, 200) };
    }
}

function _sampleColors(raw, width, height, samples, dominantCount) {
    const pixels = width * height;
    const step = Math.max(1, Math.ceil(pixels / samples));
    const buckets = new Map();
    const luminances = [];
    let alphaPixels = 0;
    let samplesSeen = 0;
    for (let pixel = 0; pixel < pixels; pixel += step) {
        const offset = pixel * 4;
        const rgb = [raw[offset], raw[offset + 1], raw[offset + 2]];
        const alpha = raw[offset + 3];
        const key = rgb.map(value => Math.round(value / 16)).join(',');
        const bucket = buckets.get(key) || { count: 0, r: 0, g: 0, b: 0 };
        bucket.count++;
        bucket.r += rgb[0];
        bucket.g += rgb[1];
        bucket.b += rgb[2];
        buckets.set(key, bucket);
        luminances.push(_luminance(rgb));
        if (alpha < 255) alphaPixels++;
        samplesSeen++;
    }

    const candidates = [...buckets.values()]
        .map(bucket => ({
            count: bucket.count,
            rgb: [bucket.r / bucket.count, bucket.g / bucket.count, bucket.b / bucket.count],
        }))
        .sort((a, b) => b.count - a.count);
    const clusters = [];
    for (const candidate of candidates) {
        let cluster = clusters.find(entry =>
            Math.abs(entry.rgb[0] - candidate.rgb[0])
            + Math.abs(entry.rgb[1] - candidate.rgb[1])
            + Math.abs(entry.rgb[2] - candidate.rgb[2]) <= 42
        );
        if (!cluster) {
            cluster = { count: 0, r: 0, g: 0, b: 0 };
            clusters.push(cluster);
        }
        cluster.count += candidate.count;
        cluster.r += candidate.rgb[0] * candidate.count;
        cluster.g += candidate.rgb[1] * candidate.count;
        cluster.b += candidate.rgb[2] * candidate.count;
        cluster.rgb = [
            cluster.r / cluster.count,
            cluster.g / cluster.count,
            cluster.b / cluster.count,
        ];
    }
    clusters.sort((a, b) => b.count - a.count);
    const dominant = clusters.slice(0, dominantCount).map(cluster =>
        _rgbColor(cluster.rgb, cluster.count / samplesSeen)
    );
    const background = clusters[0]?.rgb || [0, 0, 0];
    const darkest = [...clusters].sort((a, b) => _luminance(a.rgb) - _luminance(b.rgb))[0]?.rgb || background;
    const lightest = [...clusters].sort((a, b) => _luminance(b.rgb) - _luminance(a.rgb))[0]?.rgb || background;
    const text = _contrast(darkest, background) >= _contrast(lightest, background)
        ? darkest
        : lightest;

    const hues = dominant.map(color => color.hsl.h).filter((hue, index, list) =>
        dominant[index].hsl.s >= 12 && list.indexOf(hue) === index
    ).sort((a, b) => a - b);
    const hueDeltas = hues.slice(1).map((hue, index) => hue - hues[index]);
    const circularDeltas = hueDeltas.length
        ? [...hueDeltas, (hues[0] + 360) - hues[hues.length - 1]]
        : [];
    const hueSpan = hues.length > 1
        ? 360 - Math.max(...circularDeltas)
        : 0;
    const harmony = hues.length <= 1 || hueSpan < 28
        ? 'monocromatica'
        : circularDeltas.some(delta => Math.abs(delta - 180) <= 25)
            ? 'complementaria'
            : circularDeltas.some(delta => Math.abs(delta - 120) <= 25)
                ? 'triadica'
                : hueSpan <= 65 ? 'analoga' : 'mixta';
    const mean = luminances.reduce((sum, value) => sum + value, 0) / Math.max(1, luminances.length);
    const variance = luminances.reduce((sum, value) => sum + (value - mean) ** 2, 0)
        / Math.max(1, luminances.length);
    const contrast = _contrast(text, background);
    return {
        sampleCount: samplesSeen,
        alphaRatio: Number((alphaPixels / Math.max(1, samplesSeen)).toFixed(4)),
        dominant,
        palette: {
            primary: dominant[0] || null,
            secondary: dominant[1] || dominant[0] || null,
            accent: dominant[2] || dominant[1] || dominant[0] || null,
            background: _rgbColor(background),
            text: _rgbColor(text),
        },
        contrast: {
            textBackground: Number(contrast.toFixed(2)),
            aa: contrast >= 4.5,
            aaa: contrast >= 7,
            michelson: Number(((Math.max(...luminances) - Math.min(...luminances))
                / Math.max(0.0001, Math.max(...luminances) + Math.min(...luminances))).toFixed(3)),
        },
        harmony: { type: harmony, score: Number((1 - Math.min(1, hueSpan / 180)).toFixed(2)) },
        luminanceVariance: Number(variance.toFixed(4)),
        gradient: _gradientDirection(raw, width, height),
    };
}

function _gradientDirection(raw, width, height) {
    const cols = Math.min(32, width);
    const rows = Math.min(32, height);
    const columnMeans = Array(cols).fill(0);
    const rowMeans = Array(rows).fill(0);
    const columnCounts = Array(cols).fill(0);
    const rowCounts = Array(rows).fill(0);
    let edgePixels = 0;
    let edgeSamples = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            const luma = _luminance([raw[offset], raw[offset + 1], raw[offset + 2]]);
            const cx = Math.min(cols - 1, Math.floor(x * cols / width));
            const ry = Math.min(rows - 1, Math.floor(y * rows / height));
            columnMeans[cx] += luma;
            rowMeans[ry] += luma;
            columnCounts[cx]++;
            rowCounts[ry]++;
            if (x + 1 < width && y + 1 < height) {
                const rightOffset = offset + 4;
                const belowOffset = offset + width * 4;
                const right = _luminance([raw[rightOffset], raw[rightOffset + 1], raw[rightOffset + 2]]);
                const below = _luminance([raw[belowOffset], raw[belowOffset + 1], raw[belowOffset + 2]]);
                if (Math.abs(right - luma) + Math.abs(below - luma) > 0.2) edgePixels++;
                edgeSamples++;
            }
        }
    }
    const spread = values => {
        const means = values.map((value, index) => value / Math.max(1, (values === columnMeans ? columnCounts : rowCounts)[index]));
        return Math.max(...means) - Math.min(...means);
    };
    const horizontal = spread(columnMeans);
    const vertical = spread(rowMeans);
    const luminanceRange = Math.max(horizontal, vertical);
    const edgeDensity = edgePixels / Math.max(1, edgeSamples);
    const direction = horizontal > vertical * 1.15
        ? 'horizontal'
        : vertical > horizontal * 1.15 ? 'vertical' : 'diagonal_or_mixed';
    return {
        direction,
        measure: 'luminance',
        luminanceRange: Number(luminanceRange.toFixed(3)),
        edgeDensity: Number(edgeDensity.toFixed(4)),
        detected: luminanceRange >= 0.12 && edgeDensity <= 0.2,
    };
}

function _localTextureVariance(raw, width, height) {
    const grid = 8;
    const variances = [];
    for (let gy = 0; gy < grid; gy++) {
        const y0 = Math.floor(gy * height / grid);
        const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * height / grid));
        for (let gx = 0; gx < grid; gx++) {
            const x0 = Math.floor(gx * width / grid);
            const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * width / grid));
            let sum = 0;
            let sumSquares = 0;
            let count = 0;
            for (let y = y0; y < Math.min(height, y1); y++) {
                for (let x = x0; x < Math.min(width, x1); x++) {
                    const offset = (y * width + x) * 4;
                    const value = _luminance([raw[offset], raw[offset + 1], raw[offset + 2]]);
                    sum += value;
                    sumSquares += value * value;
                    count++;
                }
            }
            if (count > 0) variances.push(sumSquares / count - (sum / count) ** 2);
        }
    }
    return Number((variances.reduce((sum, value) => sum + value, 0)
        / Math.max(1, variances.length)).toFixed(4));
}

function _designAnalysis(raw, width, height, colors) {
    const luminance = new Float32Array(width * height);
    for (let pixel = 0; pixel < luminance.length; pixel++) {
        const offset = pixel * 4;
        luminance[pixel] = _luminance([raw[offset], raw[offset + 1], raw[offset + 2]]);
    }
    let edgeEnergy = 0;
    let edgePixels = 0;
    const regionEnergy = Array.from({ length: 3 }, () => Array(3).fill(0));
    const regionCount = Array.from({ length: 3 }, () => Array(3).fill(0));
    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const i = y * width + x;
            const gx = -luminance[i - width - 1] + luminance[i - width + 1]
                - 2 * luminance[i - 1] + 2 * luminance[i + 1]
                - luminance[i + width - 1] + luminance[i + width + 1];
            const gy = -luminance[i - width - 1] - 2 * luminance[i - width]
                - luminance[i - width + 1] + luminance[i + width - 1]
                + 2 * luminance[i + width] + luminance[i + width + 1];
            const magnitude = Math.sqrt(gx * gx + gy * gy);
            edgeEnergy += magnitude;
            if (magnitude > 0.2) edgePixels++;
            const rx = Math.min(2, Math.floor(x * 3 / width));
            const ry = Math.min(2, Math.floor(y * 3 / height));
            regionEnergy[ry][rx] += magnitude;
            regionCount[ry][rx]++;
        }
    }
    let horizontalDifference = 0;
    let verticalDifference = 0;
    let symmetryCount = 0;
    for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width / 2; x += 2) {
            const left = luminance[y * width + x];
            const right = luminance[y * width + width - 1 - x];
            horizontalDifference += Math.abs(left - right);
            const top = luminance[y * width + x];
            const bottom = luminance[(height - 1 - y) * width + x];
            verticalDifference += Math.abs(top - bottom);
            symmetryCount++;
        }
    }
    const sampleCount = Math.max(1, symmetryCount);
    const edgeDensity = edgePixels / Math.max(1, (width - 2) * (height - 2));
    const meanEdgeEnergy = edgeEnergy / Math.max(1, (width - 2) * (height - 2));
    const meanSaturation = colors.dominant.reduce((sum, color) =>
        sum + color.hsl.s * color.coverage / 100, 0
    );
    const meanBrightness = colors.dominant.reduce((sum, color) =>
        sum + color.hsl.l * color.coverage / 100, 0
    );
    const maxRegion = Math.max(...regionEnergy.flatMap((row, y) => row.map((energy, x) =>
        energy / Math.max(1, regionCount[y][x])
    )));
    const minRegion = Math.min(...regionEnergy.flatMap((row, y) => row.map((energy, x) =>
        energy / Math.max(1, regionCount[y][x])
    )));
    return {
        edges: {
            energy: Number(meanEdgeEnergy.toFixed(4)),
            density: Number(edgeDensity.toFixed(4)),
            textureVariance: _localTextureVariance(raw, width, height),
        },
        composition: {
            thirdsEnergy: regionEnergy.map((row, y) => row.map((energy, x) =>
                Number((energy / Math.max(1, regionCount[y][x])).toFixed(4))
            )),
            symmetry: {
                horizontal: Number((1 - horizontalDifference / sampleCount).toFixed(3)),
                vertical: Number((1 - verticalDifference / sampleCount).toFixed(3)),
            },
            visualNoise: edgeDensity > 0.28 ? 'high' : edgeDensity > 0.12 ? 'medium' : 'low',
            energyRange: Number((maxRegion - minRegion).toFixed(4)),
        },
        typography: {
            estimate: edgeDensity > 0.16 ? 'dense_high-contrast-regions' : 'sparse_or_indeterminate',
            relativeSize: height > width * 0.8 ? 'medium_or_large' : 'small_or_mixed',
            weight: meanEdgeEnergy > 0.12 ? 'bold_or_high-contrast' : 'regular_or_indeterminate',
            ocr: false,
        },
        style: {
            colorTemperature: _colorTemperature(colors.dominant),
            saturation: Number(meanSaturation.toFixed(1)),
            brightness: Number(meanBrightness.toFixed(1)),
            edgeDensity: Number(edgeDensity.toFixed(4)),
            symmetry: Number((1 - horizontalDifference / sampleCount).toFixed(3)),
        },
        semantic: null,
        semanticReason: 'use_semantic_image_analyzer',
    };
}

function _colorTemperature(colors) {
    const weighted = colors.reduce((acc, color) => {
        acc.red += color.rgb.r * color.coverage;
        acc.blue += color.rgb.b * color.coverage;
        return acc;
    }, { red: 0, blue: 0 });
    const delta = weighted.red - weighted.blue;
    return delta > 18 ? 'warm' : delta < -18 ? 'cool' : 'neutral';
}

async function _decodeBuffer(buffer, { mode = 'full', maxPixels, samples } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new TypeError('Se requiere un buffer de imagen no vacío');
    }
    const settings = tuning('imageDecode', {});
    const maxBytes = Math.max(1, Number(settings.maxBytes) || 26214400);
    if (buffer.length > maxBytes) {
        throw new RangeError(`La imagen excede el límite de ${maxBytes} bytes`);
    }
    const modes = ['technical', 'colors', 'design', 'full'];
    if (!modes.includes(mode)) throw new TypeError(`Modo de análisis inválido: ${mode}`);

    const magicFormat = _magicFormat(buffer);
    if (!magicFormat) {
        throw new TypeError('Formato de imagen inválido o discrepante: magic=unknown');
    }
    let metadata;
    try {
        metadata = await sharp(buffer, { animated: false }).metadata();
    } catch (error) {
        throw new TypeError(`Formato de imagen inválido (magic=${magicFormat}): ${error.message}`);
    }
    const format = metadata.format === 'heif' && magicFormat === 'avif'
        ? 'avif'
        : metadata.format;
    if (format !== magicFormat) {
        throw new TypeError(
            `Formato de imagen inválido o discrepante: magic=${magicFormat}, ` +
            `decoder=${format || 'unknown'}`
        );
    }
    if (!MIME_BY_FORMAT[format]) {
        throw new TypeError(`Formato de imagen no compatible: ${format}`);
    }
    const width = Number(metadata.width) || 0;
    const height = Number(metadata.height) || 0;
    if (!width || !height) throw new TypeError('La imagen no contiene dimensiones válidas');

    const pixelLimit = Math.max(1, Math.min(
        Number(settings.maxPixels) || 1200000,
        Number(maxPixels) || Number(settings.maxPixels) || 1200000
    ));
    const sampleLimit = Math.max(1, Math.min(
        Number(settings.samples) || 20000,
        Number(samples) || Number(settings.samples) || 20000
    ));
    const decodeScale = Math.min(1, Math.sqrt(pixelLimit / (width * height)));
    const decodeWidth = Math.max(1, Math.floor(width * decodeScale));
    const decodeHeight = Math.max(1, Math.floor(height * decodeScale));
    const sampleScale = Math.min(1, Math.sqrt(sampleLimit / (decodeWidth * decodeHeight)));
    const sampleWidth = Math.max(1, Math.floor(decodeWidth * sampleScale));
    const sampleHeight = Math.max(1, Math.floor(decodeHeight * sampleScale));

    const samplePipeline = sharp(buffer, { animated: false })
        .resize({ width: sampleWidth, height: sampleHeight, fit: 'fill' })
        .toColourspace('srgb')
        .ensureAlpha()
        .raw();
    const [{ data: raw, info: rawInfo }, sampledStats] = await Promise.all([
        samplePipeline.toBuffer({ resolveWithObject: true }),
        sharp(buffer, { animated: false })
            .resize({ width: sampleWidth, height: sampleHeight, fit: 'fill' })
            .stats(),
    ]);

    const technicalMode = mode === 'technical' || mode === 'full';
    const colorsMode = mode === 'colors' || mode === 'full';
    const designMode = mode === 'design' || mode === 'full';
    const result = {};
    if (technicalMode) {
        const exif = _parseExif(metadata.exif);
        result.technical = {
            format,
            mime: MIME_BY_FORMAT[format],
            magicFormat,
            width,
            height,
            ratio: Number((width / height).toFixed(4)),
            density: metadata.density || null,
            megapixels: Number((width * height / 1000000).toFixed(3)),
            space: metadata.space || null,
            channels: metadata.hasAlpha ? 'rgba'
                : /gray/i.test(metadata.space || '') ? 'gray' : 'rgb',
            channelCount: metadata.channels || null,
            hasAlpha: metadata.hasAlpha === true,
            alphaRatio: null,
            depth: metadata.depth || null,
            premultiplied: metadata.premultiplied === true,
            bytes: buffer.length,
            bytesPerPixel: Number((buffer.length / (width * height)).toFixed(4)),
            compression: metadata.compression || format,
            icc: _iccSummary(metadata.icc),
            exif: exif.data,
            exifError: exif.error,
            sampledStats: {
                channels: sampledStats.channels.map(channel => ({
                    min: channel.min,
                    max: channel.max,
                    mean: Number(channel.mean.toFixed(2)),
                    stdev: Number(channel.stdev.toFixed(2)),
                })),
            },
            processedPixels: rawInfo.width * rawInfo.height,
        };
    }
    const colors = _sampleColors(
        raw, rawInfo.width, rawInfo.height, sampleLimit,
        Math.max(1, Number(settings.dominantCount) || 6)
    );
    if (technicalMode) result.technical.alphaRatio = colors.alphaRatio;
    if (colorsMode) result.colors = colors;
    if (designMode) result.design = _designAnalysis(raw, rawInfo.width, rawInfo.height, colors);
    return result;
}

export async function decodeImage(inputPath, options = {}) {
    const maxBytes = Math.max(1, Number(tuning('imageDecode.maxBytes', 26214400)) || 26214400);
    const { buffer, rel } = readFileSafe(inputPath, { binary: true, maxBytes });
    const decoded = await _decodeBuffer(buffer, options);
    return {
        ok: true,
        data: {
            path: rel,
            mode: options.mode || 'full',
            ...decoded,
        },
    };
}

export const imageDecoder = { decodeImage };
export const __testing = { _decodeBuffer, _magicFormat, _hsl, _contrast, _iccSummary };
