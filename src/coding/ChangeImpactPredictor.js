import { dependencyGraph } from './DependencyGraph.js';
import { codeSymbolLayer } from './CodeSymbolLayer.js';
import { projectManifest } from './ProjectManifest.js';
import { projectManager } from '../core/ProjectManager.js';

export function predictImpact(projectRoot, files) {
    let projectId = null;
    try {
        projectId = projectManager.getActiveIdOrNull?.() || null;
    } catch (_) {
        projectId = null;
    }
    const contracts = projectManifest.getContracts?.(projectId, projectRoot) || null;
    return (Array.isArray(files) ? files : []).map(file => {
        const directDependents = dependencyGraph.dependentsOf?.(file) || [];
        const symbols = codeSymbolLayer.getForFile?.(file) || [];
        const estimatedScope = directDependents.length > 10
            ? 'large'
            : directDependents.length > 3 ? 'medium' : 'small';
        const risk = estimatedScope === 'large'
            ? 'high'
            : estimatedScope === 'medium' ? 'medium' : 'low';
        return {
            file,
            directDependents,
            symbols,
            contracts,
            estimatedScope,
            risk,
        };
    });
}
