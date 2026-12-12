export const REPAIR_STATES = Object.freeze({
    OPEN: 'open',
    HYPOTHESIS: 'hypothesis',
    CONFIRMED: 'confirmed',
    IN_PROGRESS: 'in_progress',
    VERIFIED: 'verified',
    REGRESSED: 'regressed',
    CLOSED: 'closed',
    UNVERIFIABLE: 'unverifiable',
});

export function createRepairContract(input = {}) {
    return {
        id: input.id || `repair_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        problem: {
            description: input.description || '',
            location: input.location || null,
            files: Array.isArray(input.files) ? input.files : [],
            evidence: input.evidence || [],
            criteria: input.criteria || [],
        },
        reasoning: {
            observations: [], evidence: [], inferences: [],
            hypotheses: [], refutations: [], confirmations: [],
            rootCause: null,
        },
        solution: {
            proposed: null,
            applied: [],
            dependencies: [],
            contractCheck: null,
        },
        verification: {
            testsRun: [], testsPassed: [], testsFailed: [],
            regressions: [],
            interfacesPreserved: null,
            scopeViolations: [],
            finalState: REPAIR_STATES.OPEN,
        },
        provenance: {
            createdBy: input.createdBy || 'unknown',
            createdAt: Date.now(),
            updatedAt: null,
        },
    };
}
