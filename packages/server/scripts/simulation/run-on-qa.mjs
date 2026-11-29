// Corre la simulación operativa contra la base de QA con un servidor efímero (CI y `npm run
// qa:simulation`). Solo se lanza desde scripts/qa-runner.js, que fija el entorno de QA.
import '../../config/loadEnv.js';
import { closeSmokeAuth, tokensForRoles } from '../smoke-auth.js';
import { ensureSmokeServer } from '../smoke-runner-helper.js';

const server = await ensureSmokeServer(`http://localhost:${process.env.PORT || 3001}`);
try {
    const { admin } = await tokensForRoles(['admin'], process.env.JWT_SECRET);
    Object.assign(process.env, {
        SIM_API: server.baseUrl,
        SIM_BEARER: admin,
        SIM_DB_NAME: process.env.DB_NAME,
        SIM_DB_PORT: process.env.DB_PORT,
        SIM_DB_USER: process.env.DB_USER,
        SIM_DB_PASSWORD: process.env.DB_PASSWORD,
    });
    const { main } = await import('./simulacion-operativa.mjs');
    await main();
} catch (error) {
    console.error(error);
    process.exitCode = 1;
} finally {
    await server.cleanup();
    await closeSmokeAuth();
}
