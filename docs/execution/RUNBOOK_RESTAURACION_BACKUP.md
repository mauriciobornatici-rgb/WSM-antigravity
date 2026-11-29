# Restaurar y comprobar un respaldo de WSM SportsERP

Generá el respaldo desde la raíz con `npm run db:backup -- --gzip` usando el archivo de entorno del origen elegido. El exportador usa una sola transacción de lectura repetible para las tablas InnoDB. Durante la copia, coordiná que nadie aplique migraciones ni cree, renombre o elimine tablas. La cuenta de lectura debe poder ver las definiciones de los triggers.

Conservá el SQL o su versión gzip junto al archivo `.sql.sha256`. El hash corresponde al SQL descomprimido. La primera restauración debe hacerse en una base vacía y desechable del MySQL elegido para verificar el respaldo. Fijá explícitamente `ENV_FILE`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` y `DB_NAME` para ese destino.

Ejecutá `npm run db:restore -- "ruta/al/respaldo.sql.gz"`. El comando reemplaza las tablas incluidas en el dump. Verifica el checksum disponible antes de conectar y, para dumps v2, coteja la colación del esquema antes de ejecutar el SQL. Si falla durante la restauración, descartá la copia incompleta antes del próximo intento. Comprobá cantidades de filas, triggers y conciliaciones sobre la copia restaurada.

## Respaldo histórico anterior a v2

El histórico recuperado en MySQL 8.0.46 usaba `utf8mb4_unicode_ci` y contenía 62 tablas. Se conservó su archivo original con checksum verificado. Para reproducir esa recuperación usá una copia efímera sin red, con una base destino de esa misma colación.

1. Identificá las columnas generadas desde `information_schema.COLUMNS.GENERATION_EXPRESSION` y contrastalas con los `INSERT` del dump. En este histórico fueron `invoices.letter`, `order_items.subtotal`, `picking_sessions.active_order_id` y `purchase_order_items.subtotal`.
2. Creá las tablas destino usando el DDL original. Para cada tabla afectada, creá una tabla temporal mediante `CREATE TEMPORARY TABLE ... AS SELECT ... FROM destino LIMIT 0` que contenga, como columnas ordinarias, la proyección explícita del lote histórico. Cargá ese lote en la tabla temporal y transferí a la tabla destino únicamente las columnas escribibles con `INSERT INTO destino (columnas) SELECT columnas FROM temporal`. Verificá las cantidades por tabla antes de continuar.
3. Consultá `_migrations` e `information_schema.TRIGGERS`. El histórico ya registraba la migración 029 y carecía de sus seis triggers. Sobre la copia desechable se verificó el SQL de `packages/server/migrations/029_enforce_immutable_ledgers.sql` y se repusieron sus protecciones ante `UPDATE` y `DELETE` de `journal_entries`, `journal_entry_lines` y `audit_logs`.
4. Conservá la evidencia de filas, colación, definiciones e integridad de la copia. Cualquier actualización de esquema posterior sigue el procedimiento de migraciones del proyecto.
