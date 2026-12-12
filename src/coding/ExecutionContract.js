export function buildExecutionContract({ intent, thinking = null, manifest = null } = {}) {
    return {
        version: 1,
        summary: String(intent?.summary || thinking?.narrative || '').slice(0, 1000),
        domain: String(intent?.domain || manifest?.detectedDomain || 'unknown').slice(0, 80),
        requirements: {
            essential: Array.isArray(intent?.requirements?.essential) ? intent.requirements.essential.slice(0, 40) : [],
            optional: Array.isArray(intent?.requirements?.optional) ? intent.requirements.optional.slice(0, 40) : [],
            constraints: Array.isArray(intent?.requirements?.constraints) ? intent.requirements.constraints.slice(0, 40) : [],
        },
        acceptanceCriteria: Array.isArray(intent?.acceptanceCriteria) ? intent.acceptanceCriteria.slice(0, 40) : [],
        technologies: intent?.technologies || {},
        specialization: intent?.specialization || { id: 'unknown', name: 'unknown' },
        missingRequirements: Array.isArray(intent?.missingRequirements) ? intent.missingRequirements.slice(0, 20) : [],
        contradictions: Array.isArray(intent?.contradictions) ? intent.contradictions.slice(0, 20) : [],
        updatedAt: Date.now(),
    };
}

export function contractToPromptBlock(contract, maxChars = 4000) {
    if (!contract) return '';
    const lines = ['═══════════ CONTRATO DE EJECUCIÓN (NO OMITIR) ═══════════'];
    if (contract.summary) lines.push(`Resumen: ${contract.summary}`);
    lines.push(`Dominio: ${contract.domain}`);
    if (contract.requirements?.essential?.length) {
        lines.push('Requisitos ESENCIALES (obligatorios):');
        contract.requirements.essential.forEach((r, i) => lines.push(`  E${i + 1}. ${r}`));
    }
    if (contract.requirements?.optional?.length) {
        lines.push('Requisitos OPCIONALES (no sacrificar los esenciales):');
        contract.requirements.optional.forEach((r, i) => lines.push(`  O${i + 1}. ${r}`));
    }
    if (contract.requirements?.constraints?.length) {
        lines.push('Restricciones:');
        contract.requirements.constraints.forEach((c, i) => lines.push(`  R${i + 1}. ${c}`));
    }
    if (contract.acceptanceCriteria?.length) {
        lines.push('Criterios de aceptación (verificables):');
        contract.acceptanceCriteria.forEach((a, i) => lines.push(`  A${i + 1}. ${a}`));
    }
    if (contract.specialization?.guidance?.length) {
        lines.push('Guía de especialización:');
        contract.specialization.guidance.forEach(g => lines.push(`  · ${g}`));
    }
    if (contract.missingRequirements?.length) lines.push('Requisitos ausentes detectados: ' + contract.missingRequirements.join('; '));
    if (contract.contradictions?.length) lines.push('Contradicciones detectadas: ' + contract.contradictions.join('; '));
    let text = lines.join('\n');
    if (text.length > maxChars) text = text.substring(0, maxChars - 40) + '\n…[contrato truncado]';
    return text;
}

export const executionContract = { buildExecutionContract, contractToPromptBlock };
