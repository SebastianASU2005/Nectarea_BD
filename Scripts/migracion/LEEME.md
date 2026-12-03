# Migración de clientes del sistema anterior

Script: `Scripts/migracion/migrarClientesLegado.js`

Carga en la base de datos los proyectos que ya están en marcha, sus clientes, las suscripciones con su adhesión y **todas las cuotas que ya pagaron antes del sistema**. Los clientes no vuelven a pagar nada de eso, y desde el mes siguiente el sistema les genera las cuotas como a cualquier otro cliente.

## Qué hace

| Paso | Resultado en el sistema |
|---|---|
| Proyecto | Se crea como plan mensual. Si tiene `fecha_inicio_proceso`, queda en **"En proceso"** con los meses restantes calculados; si no, queda en **"En Espera"**. También se crea su cuota mensual con el mismo cálculo que usa el panel de admin. |
| Cliente | Se crea la cuenta, confirmada y activa, con una contraseña aleatoria que nadie conoce. Si el cliente ya tenía cuenta, se usa esa (se busca por DNI y después por email). |
| Suscripción + adhesión | Igual que cuando el cliente se suscribe desde la web. |
| Cuotas ya pagadas (adhesión y mensuales) | Estado **"forzado"**: el sistema las cuenta como pagadas y el cliente las ve como pagadas. |
| Cuotas adeudadas | Estado **"pendiente"**, con vencimiento en el próximo día 10. |
| Meses pagados por adelantado | Se cargan como **saldo a favor**. El sistema los descuenta solo cada mes y esas cuotas aparecen como "Cubierto". |
| Token de subasta | 1 si la adhesión está completa (salvo que se indique que ya lo usó). |
| Resumen de cuenta | Se crea con las cuotas pagadas y el porcentaje real. |
| Fecha de alta | La de su adhesión original (`fecha_adhesion`), no la del día de la migración. |

## Qué NO hace (a propósito)

- **No envía correos ni mensajes** a los clientes.
- **No marca contratos como firmados.** Cada cliente firma su contrato digital dentro del sistema. Hasta entonces verá el aviso "Faltan firmar".
- **No crea transacciones de pasarela** para lo pagado antes: ese dinero no pasó por Mercado Pago/PayPal, así que no aparece en las métricas de recaudación del sistema.
- **No salta la verificación de identidad ni el 2FA.** No hacen falta para cargar los datos. El sistema se los pide al cliente cuando quiera pagar su próxima cuota o firmar.

## Seguridad

- **Por defecto es una simulación**: hace todo y al final lo deshace. Solo guarda si agregas `--aplicar`.
- **Valida el archivo completo antes de escribir.** Si hay errores, muestra todos juntos y no toca la base.
- **Todo o nada**: si algo falla a mitad de camino, no queda nada a medias.
- **Se puede ejecutar varias veces sin duplicar nada.** Lo migrado queda registrado en la tabla `migracion_legado` y se saltea en las siguientes ejecuciones.
- Cada proyecto y suscripción migrados quedan en la auditoría (`MIGRACION_LEGADO_*`).

---

## 1. Datos que hay que pedir

Una fila por proyecto, una por cliente y **una por cada suscripción**. Si un cliente tiene 3 suscripciones en un proyecto, son 3 filas.

### Proyectos

| Campo | Obligatorio | Ejemplo | Notas |
|---|---|---|---|
| `ref` | sí | `HUASI3` | Código corto que tú inventas, para referenciarlo |
| `nombre_proyecto` | sí | Comunidad Barrio Huasi III | |
| `plazo_inversion` | sí | 12 | Meses totales del plan |
| `obj_suscripciones` | sí | 50 | Cupo total |
| `fecha_inicio` / `fecha_cierre` | sí | 2026-05-28 / 2026-07-31 | Período de inscripción |
| `fecha_inicio_proceso` | si ya arrancó | 2026-06-01 | Cuándo empezó a correr el plan; `null` si todavía no arrancó |
| `cuota.valor_cemento_unidades` | sí | 1 | Igual que en el panel de admin |
| `cuota.valor_cemento` | sí | 10 | Precio unitario **actual** |
| `cuota.porcentaje_plan` / `porcentaje_administrativo` / `porcentaje_iva` | sí | 70 / 10 / 21 | Escritos como en el panel: **70 = 70 %** |
| `descripcion`, `forma_juridica`, `ubicacion`, `nombre_cemento` | no | | |
| `meses_restantes` | no | | Se calcula solo; ponlo solo si quieres forzarlo |
| `en_espera` | no | `true` | Carga todo pero el proyecto queda **"En Espera"**: el cron no genera cuotas hasta que lo inicies con `--iniciar` (ver abajo) |

Imágenes, lotes y demás datos visuales del proyecto se completan después desde el panel de admin.

### Clientes

| Campo | Obligatorio | Ejemplo |
|---|---|---|
| `dni` | sí | 30111222 (con o sin puntos) |
| `nombre`, `apellido` | sí | |
| `email` | sí | **el email real**: con ese email va a entrar |
| `telefono` | sí | |

### Suscripciones

| Campo | Obligatorio | Ejemplo | Notas |
|---|---|---|---|
| `ref` | recomendado | `HU-001` | Número de contrato o legajo. Si no lo pones, se arma solo, pero entonces **no cambies el orden de las filas** entre ejecuciones |
| `dni` | sí | | Del cliente |
| `proyecto` | sí | `HUASI3` | La `ref` del proyecto |
| `plan_adhesion` | sí | `contado`, `3_cuotas`, `6_cuotas` o `exenta` | `exenta` = no paga adhesión (monto 0) |
| `cuotas_adhesion_pagadas` | sí | 3 | |
| `cuotas_mensuales_pagadas` | sí | 5 | Solo las de meses que **ya pasaron**, incluido el actual si ya lo pagó |
| `cuotas_mensuales_adeudadas` | no | 2 | Meses que ya pasaron y **no** pagó |
| `cuotas_mensuales_adelantadas` | no | 2 | Meses **futuros** que ya pagó |
| `montos_cuotas_pagadas` | no | `[95000, 97850, …]` | **Monto real de cada cuota pagada**, en orden (cuota 1, 2, 3…). Tiene que haber uno por cada cuota pagada. Así el capital aportado que ve el cliente es el real |
| `cuotas_pagadas_detalle` | no | `[{ "mes": 1, "monto": 16056.9, "fecha_vencimiento": "2021-05-10", "fecha_pago": "2021-05-11", "detalle": "Recibo R05 …" }, …]` | **Detalle real de cada cuota pagada.** `mes` es el número de cuota: permite cargar cuotas adelantadas con su número real (p. ej. 83 y 84). Una cuota que el estado de cuenta computa paga pero no tiene comprobante se carga con `"monto": 0, "sin_registro": true` |
| `adhesion_pagos` | no | `[{ "monto": 35817, "fecha_pago": "2021-01-01", "detalle": "recibo R01" }, …]` | Pagos reales de la integración/adhesión. Con 1, 3 o 6 pagos se cargan tal cual; con otra cantidad, como un único pago por el total con el detalle de cada recibo |
| `monto_cuota_pagada` | no | 70000 | Un único monto para todas las cuotas pagadas (si no tienes el detalle). No se usa junto con el anterior |
| `saldo_a_favor` | no | 15000 | Dinero a favor del cliente |
| `token_disponible` | no | `no` | `no` si ya usó su token en una subasta |
| `fecha_adhesion` | no | 2026-07-05 | Para las fechas históricas de la adhesión |
| `fecha_primera_cuota` | no | 2026-08-10 | Si se sumó después del inicio del proyecto |
| `observaciones` | no | | Queda guardado en el motivo de cada cuota |

**Regla de control:** `pagadas + adeudadas` debe dar la cantidad de meses transcurridos desde su primera cuota hasta el mes actual. Si no da, el script avisa e indica qué corregir.

El formato exacto está en `datos.ejemplo.json` (datos ficticios con todos los casos: varias suscripciones por cliente, adeudadas, adelantadas, adhesión exenta, adhesión a medio pagar y proyecto sin arrancar).

> ⚠️ `datos.json` tiene datos personales de clientes: ya está en `.gitignore`. **No lo subas a GitHub.**

---

## 2. Paso a paso el día del despliegue

1. **Backup** de la base actual en Railway antes de borrarla, por las dudas.
2. Borra y recrea la base.
3. **Despliega el backend** y espera a que arranque. Así se crean todas las tablas.
4. Crea el admin: `node Scripts/seedAdmin.js` (como siempre).
5. Copia `datos.ejemplo.json` a `datos.json` y carga los datos reales.
6. **Simulación** (no guarda nada):
   ```
   node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.json
   ```
   Revisa el resultado, los avisos y el reporte `reporte-simulacion-*.json`. Corrige y repite hasta que esté bien.
7. **Aplicar**:
   ```
   node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.json --aplicar
   ```
8. Entra con una cuenta de prueba, o revisa desde el panel de admin, que los datos se vean bien.

### Ejecutarlo contra la base de Railway desde tu PC

En Railway, abre el servicio **Postgres → Variables** y copia `DATABASE_PUBLIC_URL`. Luego, en PowerShell, desde la carpeta del backend:

```powershell
$env:DATABASE_URL = "postgresql://postgres:XXXX@XXXX.proxy.rlwy.net:12345/railway"
$env:NODE_ENV = "production"   # activa SSL, necesario para Railway
node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.json
```

Antes de aplicar, **revisa la línea `Base:`** que imprime el script: tiene que mostrar el host de Railway, no tu base local.

### Cargar a todos primero y arrancar los cobros después (`en_espera`)

Si los proyectos se cargan con `"en_espera": true`, quedan en "En Espera" y el cron **no genera cuotas**. Cuando ya cargaste a todos los clientes:

```
node Scripts/migracion/migrarClientesLegado.js --iniciar=LTP02            (simulación)
node Scripts/migracion/migrarClientesLegado.js --iniciar=LTP02 --aplicar  (de verdad)
```

Para varios proyectos: `--iniciar=LTP02,OTRO,OTRO2`. Desde el **siguiente día 1**, el cron genera la cuota de cada suscriptor.

**No uses el botón "Iniciar" del panel de admin para estos proyectos.** Ese botón envía a todos los suscriptores el correo de "el proyecto comenzó" y reemplaza la fecha de inicio real por la del día del clic. `--iniciar` no envía correos y conserva la fecha real y los meses restantes.

⚠️ **Inícialos antes del día 1 del mes siguiente a la fecha de corte.** Si lo haces después de ese día 1, la cuota de ese mes no se genera. En ese caso hay que cargarla como `cuotas_mensuales_adeudadas` (o como pagada, si ya la pagó).

### Rehacer la carga de un cliente (`--deshacer`)

Si un cliente se cargó con datos incorrectos y hay que volver a cargarlo:

```
node Scripts/migracion/migrarClientesLegado.js --deshacer=LTP-02/A-01            (simulación)
node Scripts/migracion/migrarClientesLegado.js --deshacer=LTP-02/A-01 --aplicar  (de verdad)
```

Puedes pasar la `ref` de una suscripción, o la de un proyecto para deshacer todas sus suscripciones migradas. Borra solo lo que cargó la migración: la suscripción, su adhesión, sus cuotas y su resumen. **Conserva el usuario**, con su contraseña, y **el proyecto**, con imágenes y lotes. **Se niega** si el cliente ya operó en el sistema: pagos por pasarela, contrato firmado, pujas o baja.

Después se vuelve a aplicar con el archivo corregido. Si el proyecto quedó sin suscripciones, también se actualizan sus fechas, plazo, cupo, meses restantes y cuota con los del archivo.

### Cargar los montos reales de cuotas después

Si un cliente ya se migró y después llegan los montos reales de sus cuotas, agrega `montos_cuotas_pagadas` a su suscripción en el archivo y ejecuta:

```
node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.godoy.json --actualizar-montos
node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.godoy.json --actualizar-montos --aplicar
```

Solo cambia el monto de las cuotas pagadas antes del sistema y recalcula el total pagado. No toca nada más, y se puede repetir sin problema.

### Opción: esperar a que los clientes se registren solos

Si prefieres que cada cliente cree su cuenta y después vincularla:

```
node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.json --no-crear-usuarios --aplicar
```

Vincula solo a los que ya se registraron (por DNI; si no, por email) y lista los pendientes. Puedes repetirlo cada día con el mismo archivo: solo agrega a los nuevos. Cuando quieras cerrar, una ejecución sin `--no-crear-usuarios` crea las cuentas de los que falten.

---

**Cuotas adelantadas:** el sistema genera cada mes **el primer número de cuota que todavía no existe**. Si un cliente pagó por adelantado la 83 y la 84, el cron sigue con la 68, 69… y termina en la 82. Si pagó de la 73 a la 84, termina en la 72.

## 3. Qué decirle a los clientes

> "Ya puedes entrar a Loteplan con tu email. La primera vez, haz clic en **¿Olvidaste tu contraseña?** para crear tu clave. Vas a ver tu plan con todas las cuotas que ya pagaste. Para pagar tu próxima cuota, el sistema te va a pedir validar tu identidad y activar la verificación en dos pasos, y después firmar tu contrato."

Si un cliente intenta **registrarse** con su email, el sistema le dirá que ya existe: tiene que usar "¿Olvidaste tu contraseña?".

---

## 4. Detalles a tener en cuenta

- **Simulación e IDs:** cada simulación consume números de ID aunque no guarde nada. Si quieres que los proyectos queden con IDs bajos (1, 2, 3), haz las simulaciones en una copia de la base o vuelve a crearla antes de aplicar.
- **Conflictos:** si el email de un cliente ya lo usa otra cuenta con otro DNI, ese cliente no se migra y aparece en "Conflictos". Corrige el dato y vuelve a ejecutar: el resto ya migrado no se duplica.
- **Adhesión a medio pagar:** el cliente sigue pagando sus cuotas de adhesión en el sistema. Las cuotas mensuales nuevas empiezan a generarse recién cuando la completa (es la regla del sistema).
- **Redondeo de adhesión:** en 3 o 6 cuotas, cada cuota se redondea a 2 decimales y la suma puede diferir unos centavos del total. Es el comportamiento actual del sistema.
- **Resumen y meses cubiertos por saldo:** cuando el cron cubre una cuota con saldo a favor ("Cubierto"), el porcentaje del resumen se actualiza en el siguiente pago del cliente. Es el comportamiento actual del sistema.
