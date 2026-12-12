process.env.NODE_ENV = process.env.NODE_ENV || 'development';

try {
    process.loadEnvFile('.env');
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

await import('../../src/server.js');
