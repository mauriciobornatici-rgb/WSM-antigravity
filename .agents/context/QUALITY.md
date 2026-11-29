# Calidad y verificación — WSM SportsERP

Adaptación Base Codex actualizada el 2026-09-06. Las obligaciones de AGENTS/GEMINI
y los umbrales existentes se conservan. Ver [QA local](../../docs/development/QA.md).

## Comandos desde la raíz

| Comando | Alcance y límite |
|---|---|
| npm run build:common | Contratos compartidos; obligatorio tras DTO/RBAC |
| npm run typecheck | common + cliente; no tipado estático del backend JS |
| npm run lint | ESLint del cliente (con jsx-a11y) y del servidor (`packages/server/eslint.config.js`) |
| npm run qa:integration | Pruebas contra MySQL QA real (locks, concurrencia, contabilidad, idempotencia de NC, ciclo de OC); también en CI |
| npm -w @wsm/client run test:e2e | Playwright con API simulada: login, checkout POS, Excepciones POS |
| npm run test:server | Runner aislado: node --test con DB127.0.0.1:1 y claves ficticias |
| npm run test:qa-guards | Guardas de entorno y servidor HTTP de pruebas |
| npm run test:client | Vitest del cliente |
| npm run validate | common, guards, backend aislado, lint servidor, lint/tipos/tests/build cliente |
| npm run test:coverage | Backend aislado con gate90 en líneas/ramas/funciones |
| npm run qa:bootstrap -- --allow-qa-bootstrap | Migraciones/fixtures solo en wsm_qa local; exige autorización de migraciones |
| npm run qa:preflight:integrity | El mismo preflight referencial con destino QA fijo |
| npm run qa:smoke:rbac | Casos HTTP en app efímera y MySQL QA |
| npm run qa:smoke:integrity | Smoke básico; no activa los tres circuitos opcionales |

test:isolated/test:coverage:isolated son alias explícitos de los wrappers.
Los comandos directos del workspace server, preflight:integrity y smoke:* sin
prefijo qa conservan la configuración de su entorno: revisar destino antes de usarlos.
El wrapper elimina secretos heredados y aplica NODE_ENV=development únicamente
al backend; no exportar ese valor globalmente para construir el cliente.

## Ciclo y cierre

Durante cambios: test dirigido. Al cierre: validate y preflight:integrity sobre
destino revisado (el alias qa:preflight:integrity ejecuta el mismo script), más
smokes aplicables. Para cierre integral usar cobertura y E2E; no reducir umbrales.
Registrar comando, entorno, resultado y límites en [AUDIT](AUDIT.md).

MySQL QA: docker-compose.test.yml, puerto127.0.0.1:33308, tmpfs, sin binlog ni
replicación. No sustituye pruebas de backups/PITR ni staging.
Los 42 SQL históricos mantienen sus checksums. El ejecutor adapta únicamente
sintaxis legacy reconocida; nuevas migraciones deben usar sintaxis MySQL válida.

## Evidencia fechada

La cobertura, resultados de CI y pendientes de operación se registran por revisión en [TASKS](TASKS.md) y [AUDIT](AUDIT.md). El umbral del backend es 90 % en las tres métricas.
