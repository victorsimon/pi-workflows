# pi-workflows

Agentes delegados y futuros workflows con dependencias para Pi, sin Orca.

**Estado:** selección manual por categorías Baja/Media/Alta y preferencias por proyecto implementadas y contrastadas con modelos reales; primera entrega de fase 9 implementada (auto opt-in, benchmark pareado y plantillas; microbenchmark real comparable completado; evaluación representativa pendiente). Fase 8 implementada y validada con modelos reales para áreas disjuntas e integración aislada secuencial; fase 7 implementada y validada con modelos reales para el alcance declarado: revisiones dinámicas aprobadas en primer y segundo plano, con versiones/invalidez de intentos y presupuestos acumulados. Fase 6 implementada: supervisor independiente para DAG con **un escritor acotado**, checks Docker y revisión, con segunda aprobación remota del parche, con políticas de cierre y reconexión; fases 1–5 completas: historial durable por proyecto, recuperación de resultados confirmados y escrituras incompletas inciertas, además de artefactos privados con SHA-256, contratos JSON, comprobaciones aprobadas en Docker local y revisor independiente. **Ejecución completada no significa cambio verificado. Nunca integra automáticamente en la rama original.** El flujo completo se probó en TUI con Docker real y agentes simulados, y después con cinco agentes reales (`gpt-6-luna`, esfuerzo `low`): verificación aprobada y evidencia contrastada independientemente. Las fases anteriores sí tienen pruebas reales de escritor/presupuestos. Los agentes lectores siguen sin sandbox del SO; no hay tope exacto de facturación ni reanudación automática. El supervisor lector/escritor se probó cerrando Pi y abriendo otro proceso con modelos simulados, y después con cinco agentes reales `gpt-6.1-sol`/`low`, Docker real, adopción y publicación aprobada ligada a hashes. Escritores/checks/revisión también funcionan en background; la publicación requiere `/workflow review` y decisión humana ligada a hashes. La recuperación también se validó con cinco agentes reales (`gpt-6.1-terra`, `low`) y posterior recarga: mismo run confirmado, vigencia actual y ningún replay. El plan completo y las puertas de salida están en [ROADMAP.md](ROADMAP.md).

## Assisted N-iteration campaigns

`/workflow campaign new N` creates a durable, human-paced campaign ledger. `open`, `link`, `close`, `finish`, `stop`, `status` and `list` track sequential iterations, sealed verified workflow evidence and explicitly human-attested PR/merge/CI results. Ordinary per-run human approvals are unchanged; campaigns launch no agents, Git writes or network operations. See [ASSISTED-CAMPAIGNS.md](ASSISTED-CAMPAIGNS.md) for the complete command sequence and limits. This is not the autonomous capability proposed in [AUTONOMOUS-ITERATIONS.md](AUTONOMOUS-ITERATIONS.md).

## Qué hace ahora

`workflow_agent` ejecuta una tarea en un proceso Pi independiente por RPC:

- Usa el proveedor/modelo seleccionado en la sesión principal y el directorio de trabajo actual; razonamiento `off`.
- El contexto principal no se hereda: hay que incluir la tarea y el contexto relevante.
- Herramientas fijas: `read`, `read_chunk`, `grep`, `find`, `ls`. Sin shell ni escritura. `read_chunk` lee archivos UTF-8 por bytes (máximo 8192 por llamada), también líneas largas; seguir nextOffset hasta totalBytes.
- Desactiva extensiones, MCP, skills, templates y archivos de contexto **descubiertos**. Solo carga explícitamente el helper propio de solo lectura `agent-read.ts`; no el orquestador ni configuración del proyecto.
- Ignora recursos de proyecto sujetos a confianza (`--no-approve`). Conserva la configuración global de modelos/autenticación de Pi. Un proveedor implementado únicamente por una extensión no estará disponible en el hijo.
- `--offline` evita refrescos automáticos de catálogos; **no impide las llamadas al proveedor** necesarias para la tarea.
- Desactiva reintentos y compactación automáticos. No reanuda conversaciones ni persiste sesiones hijas.
- Una delegación individual o workflow activo por instancia; la llamada espera al resultado. Dentro del DAG se permiten varios nodos concurrentes. No es ejecución de fondo.
- Deadline de 120 segundos por defecto, configurable entre 1 y 600 segundos. Cancelar, cambiar de rama o cerrar/recargar la sesión cancela el hijo.
- Solo presenta éxito después de `agent_settled`, una respuesta final completa y estadísticas válidas. Terminar un turno o aceptar el prompt no basta.
- Devuelve texto final y uso/coste reportado por la sesión hija. El total de coste es agregado: no hay desglose fiable por categoría. Las llamadas fallidas también pueden consumir tokens aunque no devuelvan estadísticas.
- Limita cada registro RPC a 4 MiB y el tráfico total a 32 MiB. El delegado individual añade límites fijos: un agente, duración solicitada, 200000 tokens observados y 256 KiB de texto final. Por encima del límite se rechaza el resultado; entre 50 KB y ese límite, el texto visible se trunca a 2000 líneas/50 KB y se conserva completo en un archivo temporal privado. No hay purga propia: esos archivos permanecen hasta su eliminación o limpieza del sistema.

## Workflows con dependencias: `workflow_run`

Tras `/reload`, pide al agente que use `workflow_run` para proponer un plan, de solo lectura por defecto. Antes de ejecutar:

1. **DAG aceptado tal como se propone, sin resumen en pantalla ni editor JSON.** Se guarda un documento privado `.md` fuera del repositorio y Pi indica: «Puedes revisarlo ahí». Incluye tareas, dependencias, clasificación Baja/Media/Alta y motivos, scopes, checks, límites y condiciones de ejecución. El agente propone cada `reasoning: {level: "low"|"medium"|"high", reason: "motivo breve"}` según complejidad real, no por ser lector/escritor. No se lanza un clasificador adicional. Si no encaja, cancelar y pedir otra propuesta; no editar el `.md` para cambiar la ejecución.
2. Por cada categoría presente, Pi pregunta **modelo/proveedor** entre los disponibles/autenticados y después **effort compatible** con ese modelo. Solo pregunta por categorías usadas. Puedes usar el mismo modelo en todas o modelos distintos, y una necesidad Alta puede tener effort medium si así lo eliges. La asignación anterior del proyecto se propone primero cuando sigue disponible; siempre puedes cambiarla y siempre debes confirmarla.
3. Tras elegir modelos/effort, Pi pregunta **«¿Activar límites de presupuesto?»**, con **No** como primera opción y selección por defecto. No desactiva los límites técnicos de agentes, duración y resultados; solo los umbrales de tokens/coste. Si eliges Sí, abre un editor pequeño con los límites numéricos sugeridos para cambiarlos. Esc en la pregunta/editor cancela sin lanzar agentes ni guardar perfiles.
4. El mismo `.md` se actualiza con modelos/efforts efectivos, modo de presupuesto, imágenes fijadas, tarifas y condiciones completas. **Confirmación final breve**, con la ruta al documento: aceptar autoriza ese plan/configuración, no integración automática en tu rama. Ningún nodo empieza antes. Cancelar selección o confirmación no lanza agentes ni guarda elecciones; las preferencias se guardan tras aceptar, nunca autorizan futuros runs.

### Documento de propuesta

Se crea en un directorio temporal privado `pi-workflows-proposal-…/plan.md` (0700/0600), fuera del Git original. Tareas y dependencias se presentan como Markdown legible; el archivo es de consulta, no un canal de edición. Antes y después de confirmar se comprueba SHA-256; una alteración bloquea el lanzamiento. La referencia queda ligada a la aprobación de background y los bytes exactos aprobados se copian a evidencia inmutable `approval-document.txt`, incluso si luego desaparece o cambia el `.md` temporal. No hay purga automática propia del documento; no incluyas secretos.

Solo se simplifica la propuesta inicial. La aprobación de revisiones dinámicas y la segunda confirmación de publicación conservan sus gates y detalle de evidencia; no se aceptan automáticamente.

Ejemplo del formato interno de propuesta (no se abre para editar durante la selección):

```json
{
  "title": "Explorar implementación y pruebas",
  "defaultEffort": "off",
  "concurrency": 2,
  "nodes": [
    { "id": "code", "title": "Implementación", "task": "Localiza los puntos de entrada y módulos principales.", "expectedResult": "Rutas y responsabilidades con evidencia.", "dependsOn": [], "reasoning": {"level":"low","reason":"Localizar entradas conocidas sin diseñar cambios."} },
    { "id": "tests", "title": "Pruebas", "task": "Localiza las pruebas existentes y explica qué cubren sin ejecutarlas.", "expectedResult": "Rutas, cobertura observada y lagunas.", "dependsOn": [], "reasoning": {"level":"medium","reason":"Relacionar pruebas con comportamientos y lagunas."} },
    { "id": "summary", "title": "Síntesis", "task": "Sintetiza los hallazgos de las dependencias y distingue hechos de hipótesis.", "expectedResult": "Resumen contrastable con referencias.", "dependsOn": ["code", "tests"], "reasoning": {"level":"medium","reason":"Contrastar hallazgos y separar hechos de hipótesis."} }
  ]
}
```

La categoría describe la necesidad estimada; `effort` es una selección humana independiente, filtrada por compatibilidad con el modelo. El plan confirmado contiene `profiles` con un `{provider, model, effort}` por categoría presente. El DAG resuelve cada nodo con esa tabla, sin overrides arbitrarios de modelo/effort. Cambiar `/model`, esfuerzo de sesión o preferencias después no modifica el run ni sus nodos pendientes; no se cambia la sesión principal.

### Preferencias de modelo/effort por proyecto

Se guardan solo proveedor, ID de modelo y effort, **sin credenciales**, en `<agentDir>/workflows/preferences/<SHA256 del cwd canónico>/<low|medium|high>.json` (directorios 0700, archivos 0600). Proyecto usa el mismo cwd canónico que el historial; subdirectorios distintos tienen namespaces distintos y aliases del mismo directorio coinciden. Cada categoría se actualiza atómicamente; otras categorías conservan sus preferencias. Son configuración de propuesta, no memoria/skills aprendidas ni autorización. No hay preferencias globales entre repositorios ni caché de consentimiento.

En el siguiente workflow se propone primero el modelo recordado y su effort. Si el modelo ya no está disponible/autenticado o ese effort dejó de ser compatible, se avisa y se exige otra selección: nunca se sustituye silenciosamente. Si una preferencia está corrupta/no es privada, se avisa y no se aplica. Un fallo al guardar tras la confirmación impide iniciar agentes; si se interrumpe la escritura de varias categorías, puede quedar guardada una parte de las elecciones ya confirmadas, siempre como sugerencias. El último archivo confirmado de cada categoría es la propuesta vigente.

Compatibilidad: los historiales y planes anteriores sin `profiles` conservan modelo común y `defaultEffort`/`effort` originales. Al proponer hoy un plan antiguo o un DAG sin `reasoning`, la UI añade una clasificación **provisional basada en el effort anterior**, marcada como provisional en el documento; para corregirla se cancela y se pide otra propuesta. No finge un análisis semántico nuevo. Con perfiles aprobados, `defaultEffort`/provider/model de nivel superior son campos legacy, no la asignación efectiva. Los registros/dashboard/resultados exponen categoría, modelo por nodo y effort solicitado/efectivo; `details.profiles` recoge la tabla. `workflow_agent` ligero no cambia: sigue usando el modelo de sesión y effort off.

Validación de esta ampliación: tipos y **270 tests con Docker**, incluidos modelos/efforts distintos, preferencia ausente/corrupta/no disponible, cancelación sin guardado, proyectos separados, fallo de escritura sin lanzamiento, perfiles congelados en background y recuperación por versión tras reclasificar un lector. TUI nativa `--profiles`: tres categorías, modelos distintos y propuestas recordadas tras reload; regresiones de writer/checks/recovery y revisión dinámica background pasan. Prueba real posterior completada para asignaciones y preferencias guardadas (detalle abajo). No se incrementan presupuestos ni se repiten agentes para completar una selección.

### Límites y fallos del DAG

- Entre 1 y 16 nodos; concurrencia de 1 a 4, con 2 por defecto. IDs únicos, dependencias existentes y sin ciclos. Cada nodo declara tarea y resultado esperado; se rechazan campos extra, incluidos modelos por nodo o un supuesto `approved`. Las capacidades son `read`, `write` y `review`, más comandos de comprobación declarados y aprobados para Docker; no permisos arbitrarios ni ejecución de comandos en el host.
- Todos los procesos delegados tienen las mismas herramientas de **solo lectura**, sin shell, extensiones descubiertas ni MCP (solo el helper read_chunk propio). Un nodo `mode: "write"` devuelve propuestas JSON; el host valida y escribe, no el agente. `workflow_run` requiere TUI; en RPC/print se rechaza, sin una opción de saltarse la aprobación. `workflow_agent` sigue disponible para delegación individual sin este asistente de planificación, con modelo de la sesión y esfuerzo `off`.
- En planes nuevos, effort por categoría elegido y confirmado en su selector; los overrides discordantes por nodo se rechazan. El default off y overrides antiguos se conservan solo para leer/sembrar propuestas legacy. Deadline por nodo: 120 segundos por defecto, hasta 600.
- Antes de lanzar cada nodo se verifica disponibilidad/autenticación y compatibilidad de esfuerzo. Si cambian, el nodo se bloquea y solicita una nueva propuesta mediante su error; no hay reconfiguración en marcha ni fallback silencioso.
- El hijo comprueba por RPC que el proveedor, modelo y esfuerzo efectivos coinciden exactamente con los solicitados **antes de enviar el prompt**. Si Pi los ajustó, falla sin lanzar la tarea. Los proveedores definidos solo por extensiones siguen sin estar disponibles en el hijo.
- Solo se lanzan nodos cuyas dependencias han terminado correctamente. Un fallo/timeout bloquea sus descendientes; las ramas independientes continúan. La cancelación global impide nuevos lanzamientos y espera la limpieza de los hijos activos.
- Un nodo recibe tarea/resultado esperado y dependencias **directas**, no conversación principal ni otras ramas. **No se recortan prefijos**: si un resultado no cabe en la inclusión inline (8k caracteres para lectores, 4k para writer/review/planner), se pasa referencia al artefacto completo de ese intento con path/hash/bytes. El host puede incluirlo íntegro si el mensaje final cabe; en otro caso exige lecturas completas verificadas con read_chunk. Si no hay referencia válida o falta contenido, bloquea/falla el consumidor; nunca completa con truncated:true. Los 16000 caracteres siguen limitando el mensaje inicial, no el total recuperable de artefactos. Un exceso de metadatos bloquea, no trunca. Datos e instrucciones se mantienen separados como contenido no confiable.
- El padre recibe estados y resultados de los nodos terminales, no todos los resultados intermedios. Estos se pueden inspeccionar en el dashboard. Un fallo de una síntesis puede dejar resultados útiles solo en el panel. El resultado global se marca como error si no completan todos los nodos.
- El consumo de los hijos se agrega una sola vez en el resultado de la herramienta. Si un fallo solo dejó uso parcial, se marca incompleto; si falta coste reportado no se inventa un coste para el contador nativo. No representa una factura.

## Presupuestos (`limits`)

La pregunta opcional aparece **después** de los perfiles y siempre propone **No**, sin recordar una activación anterior. Elegir Sí muestra valores sugeridos editables (incluidos los límites técnicos, dentro de sus máximos); cancelar no ejecuta nada. El DAG/scopes no se editan en este formulario. El documento Markdown final conserva el modo exacto y sus valores.

- `spendingLimits: false`: no se detiene por tokens/coste, aunque permanezcan valores numéricos sugeridos en `limits`; el panel los muestra sin umbral. Se sigue recogiendo todo uso/coste disponible. **Puede haber gasto** hasta la parada por límites técnicos o cancelación.
- `spendingLimits: true`: se aplican los umbrales de tokens y, si está definido, coste. No son topes exactos de facturación. Sugerencias: las de la propuesta; si no hay coste, 0.3 USD como valor editable, **no una estimación**. Se puede omitir ese campo para usar solo umbral de tokens.
- Agentes, duración y bytes permanecen activos en ambos modos. Ediciones inválidas, agentes insuficientes para el DAG o campos extra se rechazan antes de lanzar.
- Compatibilidad: un plan/historial anterior sin `spendingLimits` conserva su aplicación histórica de tokens/coste. Los runs nuevos de la TUI requieren esta elección; el flag queda fijado en aprobación, historial, evidencia y supervisor. No se cambia a mitad de ejecución ni por una revisión del DAG.

Valores técnicos/defaults y sugerencias cuando se omiten:

| Campo | Por defecto | Máximo configurable |
|---|---:|---:|
| `maxAgents` | 16 | 16 |
| `maxDurationSeconds` | 600 | 3600 |
| `maxTokens` | 200000 sugeridos; inactivo si presupuesto No | 10000000 |
| `maxResultBytesPerNode` | 262144 (256 KiB) | 4194304 |
| `maxResultBytesTotal` | 1048576 (1 MiB) | 16777216 |
| `maxReportedCostUSD` | Sin umbral; al activar se sugiere 0.3 USD si falta | 1000 USD |

- `maxAgents` cuenta reservas/intentos de delegación, no turnos ni peticiones al proveedor. No se reembolsa al fallar un agente. El plan no puede pedir más nodos/concurrencia que su presupuesto de agentes.
- La duración empieza **después de confirmar**, incluye preparar el snapshot y ejecutar nodos. Activa aborto y evita nuevas llamadas; la limpieza puede durar más. La espera humana para revisar el parche no consume tiempo de ejecución de agentes. No es un límite de CPU/RSS ni un plazo garantizado al milisegundo.
- Los límites de resultados cuentan **bytes UTF-8 de textos finales de los agentes** antes de retenerlos/aplicarlos; no logs, duplicados en archivos temporales ni el snapshot Git. El parche generado tiene además un máximo igual a `maxResultBytesTotal`, separado de esa suma. No es un presupuesto global de disco/memoria.
- Cuando el presupuesto está activado, tokens y coste son **umbrales observacionales**, usando el máximo acumulado visto por agente, no la suma de cada evento. Al alcanzarlos se abortan los activos, no se lanzan más nodos y se espera su cierre. Se mantiene la primera causa de parada y se siguen recogiendo datos finales disponibles.
- El uso puede llegar tarde, faltar o aumentar con llamadas ya iniciadas. Sin telemetría no se puede aplicar ese umbral: se muestra como desconocida/incompleta, sin inventar cero; siguen vigentes agentes, tiempo y resultados. **No se garantiza un tope de facturación.**
- Ampliar un límite exige otra propuesta aprobada. El dashboard muestra presupuesto, uso conocido y motivo de parada; el resultado global distingue `budget_exceeded`.

## Escritor único, con alcance explícito

Un plan puede incluir **un solo** nodo como este:

```json
{
  "id": "change",
  "title": "Proponer un cambio pequeño",
  "task": "Actualiza src/parser.ts según los hallazgos previos, conservando validación y errores.",
  "expectedResult": "Propuesta JSON con el contenido completo del archivo permitido.",
  "dependsOn": ["analysis"],
  "mode": "write",
  "writePaths": ["src/parser.ts"]
}
```

- `writePaths` son de 1 a 8 **archivos relativos exactos a la raíz Git**, con **ocho paths en total** entre todos los escritores, sin globs, directorios, traversal, rutas absolutas, separadores Windows ni alias de mayúsculas. Los lectores no pueden declarar esos permisos.
- Requiere proyecto confiable y repositorio Git con `HEAD` confirmado y limpio. Se rechazan cambios preparados, archivos no ignorados sin seguimiento y cambios locales ocultos por flags del índice. Nunca se hace stash, reset ni commit de tus cambios.
- La aprobación muestra raíz, commit base, alcance, herramientas y presupuestos. Tras confirmar se revalida y crea un worktree privado separado, sin checkout automático. Se hidrata con blobs crudos: no se ejecutan hooks, smudge/clean filters, fsmonitor, external diff ni textconv. Los comandos Git los ejecuta el host con argumentos fijos, no el agente.
- Esta primera versión soporta snapshots de archivos regulares, rutas ASCII, hasta 2000 archivos, 4 MiB/archivo y 64 MiB en conjunto. Rechaza symlinks, submódulos, hardlinks y clones parciales/promisor; los filtros/CRLF que hagan diferir el working tree del blob canónico también se rechazan. Los archivos ignorados no se copian.
- Cada escritor trabaja desde su propio snapshot de la misma base aprobada; sigue siendo **exclusivo**, sin otros escritores/lectores simultáneos mientras propone y el host aplica/valida. Con varios escritores, los lectores/revisor usan el worktree de integración, que contiene solo los cambios ya integrados. Las dependencias transmiten hallazgos/evidencia, no trasladan automáticamente código entre worktrees de escritores. Las lecturas posteriores pueden observar los cambios del worktree aislado, no de tu rama. No es confinamiento de lectura: un agente todavía puede leer rutas absolutas externas.
- El escritor solo devuelve `{"changes":[{"path":"src/parser.ts","content":"contenido completo"}]}`. El host valida **todos** los cambios antes de escribir: solo creación/actualización de texto UTF-8, sin borrado, renombrado ni cambios de permisos. Se deniegan `.git`, componentes ocultos y archivos de instrucciones/configuración/autocarga protegidos (por ejemplo `AGENTS.md`, `CLAUDE.md`, `SKILL.md`, ciertos manifiestos y lockfiles; la política exacta está en `validateWritePaths`).
- El host rechaza enlaces, archivos especiales, alias, destinos ignorados preexistentes, fuente cambiada desde la aprobación y modificaciones reales del worktree fuera de alcance. No se confía en el resumen del modelo. Antes de publicar vuelve a auditar el árbol completo y genera el diff entre objetos Git, sin filtros.
- **Segunda confirmación:** si el workflow completó y hay cambios, se cierra el panel para mostrar el diff y preguntar si guardar el parche para **integración manual**. Cancelar/declinar no publica ni integra nada. No se marca al escritor completado antes de terminar validación/revisión/publicación.
- Al aceptar, se publica para integración manual la referencia al `diff.patch` privado e inmutable (`0600`) del run, con raíz/base y ruta en el resultado/dashboard. El diff ya retenido como evidencia no se duplica. No se ejecuta `git apply`, merge, checkout ni cherry-pick. Solo se ejecutan las comprobaciones declaradas/aprobadas, dentro del contenedor descrito abajo; nunca hay fallback de pruebas al host. Revisa el parche y el estado actual de tu repositorio antes de integrarlo manualmente; puede contener código incorrecto o malicioso.
- El worktree se retira tras terminar, fallar o cancelar. Si falla la limpieza, se conserva el directorio privado y se informa su ruta; no se roban locks de Git ni se presenta éxito silenciosamente. El parche publicado permanece para inspección hasta su borrado/limpieza del sistema. Los worktrees comparten el almacén de objetos Git: pueden quedar blobs/árboles no alcanzables hasta su GC, incluso si no publicas el parche; la extensión no borra objetos compartidos ni ejecuta GC.

No es un sandbox del SO ni protege frente a otros procesos hostiles de tu mismo UID que manipulen rutas concurrentemente. La configuración global de proveedores/autenticación de Pi sigue siendo de confianza del usuario; sus helpers mantienen las capacidades que les concede Pi. La prevención frente al agente se basa en que **no dispone de escritura ni shell** y el host aplica propuestas acotadas; no se habilitarán herramientas de escritura directa sin aislamiento adicional.

## Evidencia y verificación (fase 4)

### Finalización no es verificación

- `details.executionState` describe la ejecución del grafo. `details.verification` describe **solo** las comprobaciones declaradas y la revisión del modelo, no corrección general ni una certificación de seguridad.
- Un cambio solo obtiene `verification.status: "passed"` si hay al menos una comprobación host aprobada que devuelve código 0 con limpieza confirmada, un revisor separado con veredicto válido y las referencias exactas, y el snapshot/diff siguen intactos.
- Sin pruebas o sin revisión: `state: "unverified"`, error señalado y aviso explícito, aunque el escritor haya terminado. Un parche puede guardarse para inspección manual con esa advertencia; **no pasa a estar verificado por aprobar su publicación**. Es un cambio respecto a la fase 3.
- Tests fallidos/incompletos, JSON inválido, referencias inventadas o evidencia modificada no producen un parche verificado. Un fallo de comprobación bloquea la revisión dependiente; no se gasta otro agente para aprobar un fallo conocido.
- El revisor usa `mode: "review"`, es otro proceso de Pi sin contexto conversacional del escritor y debe depender directamente de **todos** los escritores. Máximo uno en esta versión. Devuelve solo `{"verdict":"pass"|"fail","evidenceRefs":["id@sha256"],"findings":[]}`. El host aporta referencias de snapshot/diff/checks/integración y requiere la entrega completa de esos archivos, logs de checks y evidencia individual de los escritores antes de aceptar el veredicto. Copiar las refs sin recibir los datos no basta. Esto prueba **entrega**, no comprensión ni calidad de la revisión: el veredicto sigue siendo una opinión con alcance limitado.

### Artefactos

Cada `workflow_run` confirmado guarda en un directorio persistente privado por proyecto/run (`0700`, archivos `0600`): plan aprobado/configuración fijada, resultados completos retenidos, eventos acotados, diff, inventario SHA-256 del snapshot, salida y hechos de las comprobaciones, y `manifest.json` final incluso ante fallos/cancelación de ejecución gestionados, si el almacenamiento lo permite. Un fallo de retención/integridad impide anunciar verificación correcta.

El resultado incluye rutas y referencias `id@sha256`; `details.evidence` añade ruta y SHA-256 del manifiesto. Este recoge estado global, ejecución, verificación, presupuestos, nodos y referencias de los archivos; el SHA del parche publicado se liga al diff. `complete` indica integridad/retención del conjunto, **no corrección funcional**. Un artefacto cambiado invalida la verificación y no se anuncia éxito.

No se guardan bloques de razonamiento ni argumentos de herramientas: los eventos registran inicio/configuración, nombre de herramienta, cierre y uso final disponible. El plan y los comandos aprobados sí se conservan, igual que resultados y logs de pruebas; pueden contener datos privados. No incluyas secretos. Hay hasta 256 eventos/nodo y 8 KiB/evento, con marcadores de truncado; errores se acotan a 8000 caracteres. El límite del conjunto es `2 × maxResultBytesTotal + 8 MiB`, con 1 MiB reservado al manifiesto; excederlo impide una verificación completa.

No se purgan automáticamente. El snapshot de entrada de pruebas y el worktree se eliminan al terminar, pero los artefactos sobreviven a la sesión. La fase 5 recupera resultados confirmados, **no reanuda trabajos**. Un cierre forzado puede dejar evidencia incompleta, worktrees o contenedores; no se limpian ni relanzan automáticamente al recuperar. El delegado ligero `workflow_agent` conserva su comportamiento previo, sin este bundle/historial durable.

### Contratos JSON entre nodos

Un lector puede declarar, por ejemplo:

```json
"outputContract": { "fields": [
  { "name": "paths", "type": "strings" },
  { "name": "summary", "type": "string" }
] }
```

Todos los campos son obligatorios y no se permiten extras. Tipos acotados: `string`, `number` finito, `boolean` y `strings` (hasta 256 cadenas), máximo 16 campos únicos. No hay esquemas externos, `$ref`, código ni regex suministradas por el modelo. JSON inválido hace fallar al productor y bloquea consumidores. Los consumidores reciben el objeto validado y su texto original; si no cabe inline, usan el artefacto completo con entrega requerida y verificada. Sin una referencia íntegra, se bloquean en vez de recibir JSON truncado. Escritor y revisor tienen formatos fijos, no contratos personalizados.

### Comprobaciones aisladas y aprobadas

Los planes con escritor pueden añadir `checks` (hasta 8). Ejemplo para el repositorio de prueba de `message.txt`:

```json
"checks": [{
  "id": "contents",
  "image": "alpine:latest",
  "argv": ["/bin/sh", "-c", "printf 'Después de la prueba.\\n' | cmp -s - message.txt"],
  "timeoutSeconds": 10
}]
```

Añade además un nodo lector `mode: "review"` dependiente del escritor; el host le proporciona rutas y refs de evidencia. Los comandos **no** provienen de la respuesta del escritor/revisor: se declaran en el plan y se confirman antes de lanzar agentes.

- Requiere Docker **local por Unix socket**, engine Linux con seccomp y límites de memoria/pids/CPU/swap. La imagen debe estar ya instalada; se fija por ID antes de la confirmación. No se descargan imágenes, no se instalan dependencias y no hay alternativa al host si el aislamiento falta. Se rechazan imágenes con volúmenes declarados.
- El comando aprobado sustituye entrypoint/CMD; sin healthcheck. Usuario `65534`, red `none`, rootfs read-only, capacidades eliminadas y `no-new-privileges`. Solo se monta una copia del snapshot en `/workspace`, read-only y **sin `.git`**; nunca el repositorio original ni socket Docker, home o credenciales del host. Cliente Docker con configuración vacía, sin proxies/entorno del host dentro del contenedor.
- Límites fijos por comprobación: 1 CPU, 512 MiB memoria/swap, 32 pids y `/tmp` tmpfs de 64 MiB (`nosuid,nodev,noexec`). Timeout de ejecución por defecto 30 s, máximo 120 s; crear/eliminar el contenedor puede tardar más. Todo sigue sujeto al deadline global. Se captura stdout/stderr combinado, máximo 64 KiB; excederlo no puede pasar como test correcto.
- Se crea el contenedor antes de arrancarlo para poder cancelar sin carreras de creación. Timeout/cancelación retiran el contenedor y esperan el cierre del cliente; limpieza incierta significa fallo, no éxito. Un daemon caído/cierre forzado puede exigir inspección manual por el nombre `piwf-…`, conservado cuando hay resultado.
- El escritor permanece exclusivo durante estas comprobaciones. Se vuelven a contrastar snapshot/diff/evidencia después de la revisión; una mutación no reutiliza resultados previos como si siguieran siendo válidos.
- Necesitas confiar en Docker y la imagen elegida. Los tests pueden ser deficientes o limitarse a `exit 0`; pasar esas pruebas y una revisión no garantiza corrección ni seguridad general. Tests que necesitan escribir en el proyecto, red o dependencias no disponibles **fallarán**, sin ampliar permisos ni instalar nada automáticamente.

## Integridad de entradas entre nodos

El fallo histórico de truncado por mitades está corregido: 10823/11680/26616 caracteres no se convierten silenciosamente en prefijos de 2705/2920/6654. Presupuesto de ejecución/retención y capacidad del mensaje son límites distintos; aumentar tokens no arregla ni habilita recortes. Se conservan resultados originales y, para outputs transformados por el host (por ejemplo el resumen de un escritor), el artefacto exacto que consumirán sus dependientes.

El helper confiable read_chunk no habilita bash ni escritura. Pagina UTF-8 por byte offset, conserva límites de caracteres/BOM y devuelve contenido, siguiente offset, tamaño total y hash del fragmento. Resuelve la limitación del read nativo sobre una línea de más de 50 KiB, cuyo aviso sugería una shell no disponible. El host valida cada resultado de lectura contra los bytes del artefacto esperado, fusiona rangos y exige cobertura completa; errores, huecos, versión distinta, snippets y afirmaciones del modelo no cuentan. Leer el archivo completo con read nativo también vale si los bytes entregados coinciden exactamente.

Cada intento guarda `node-…-prompt.txt` con el **mensaje de tarea exacto enviado por RPC** (no todo el system prompt/conversación interna del proveedor) y `node-…-inputs.json` con ref/hash/bytes de origen, inline o referencia, acuse de inicio, rangos entregados y completitud. `inputsRef`/`inputComplete` aparecen en registros e historial; las fuentes quedan ligadas a intentos/versiones concretos y las revisiones invalidan las referencias anteriores. No se almacenan argumentos generales de herramientas ni razonamiento; sí este mensaje y metadatos de entrega, que pueden duplicar contenido privado ya aprobado: no incluyas secretos.

El revisor debe recibir datos completos de la prueba host, no solo sus refs. Un JSON pass sin entrega completa de una entrada requerida produce fallo, sin publicación. La retención/hash de archivos sigue siendo distinta de entrega y comprensión. Los historiales antiguos no se reescriben: sin estos nuevos artefactos su entrega histórica no queda atestiguada retroactivamente. Cuotas existentes de resultados/artefactos/RPC/deadline permanecen; si no cabe o no termina la lectura, se falla de forma explícita, sin subir límites, sustituir modelos ni reintentar.

Pruebas: dependencias largas y JSON grande, líneas únicas >50 KiB, Unicode/BOM, fuentes cambiadas, lecturas parciales/erróneas, refs copiadas sin datos, cobertura con huecos y transportes RPC simulados. Lectura UTF-8 y verificación no equivalen a comprensión del modelo. Validación con proveedor real de esta corrección pendiente.

## Persistencia y recuperación (fase 5)

- Al confirmar un DAG se crea `<agentDir>/workflows/<SHA256 del cwd canónico>/run-<timestamp>-<UUID>/`. `agentDir` es el de Pi (incluido `PI_CODING_AGENT_DIR`); no se escribe historial en el repositorio. Se conserva sesión de origen, configuración aprobada/imagen fijada, base inicial y una identidad de versión de Pi/Node/código del ejecutor. El UUID del run es estable; los alias `w1` de pantalla son locales.
- `identity.json` fija la identidad/configuración. `journal.jsonl` persiste eventos acotados mediante escritura y `fsync`, sin razonamiento ni argumentos de herramientas. `checkpoint.json` se publica con temporal privado + `fsync` + rename + sincronización del directorio; se serializan actualizaciones concurrentes. Se guardan intenciones antes de delegar, crear el worktree/contenedor, aplicar propuestas y publicar; los nombres/rutas ayudan a inspeccionar recursos inciertos.
- Los resultados/checkpoints solo referencian artefactos ya publicados atómicamente. Después de cerrar hijos/checks y limpiar el worktree, `manifest.json` queda sellado por `commit.json` con hashes de identidad, manifiesto y journal. Un manifiesto sin ese commit **no confirma la finalización del run**. Temporales incompletos no reemplazan checkpoints válidos.
- Al iniciar, recargar o cambiar sesión/rama, se restaura la vista de resultados guardados del **mismo cwd canónico**, aunque procedan de otra sesión/ramificación. `/workflow history` vuelve a leerlos y abre el panel; durante una ejecución se conserva la vista activa, sin refrescarla por debajo. `/workflow` sigue abriendo el dashboard vivo. No se inyecta el historial en el contexto del modelo ni se añade de nuevo consumo a las estadísticas nativas de Pi.
- Sin commit: escritores **inciertos**, otros nodos **interrumpidos**; lectores con resultado y contrato ya confirmados en checkpoint pueden recuperarse. Una ejecución incompleta también podría seguir viva en otro proceso: esta instancia no la supervisa ni la cancela. No hay reintentos, publicación, integración, retirada de recursos ni llamadas al modelo durante la recuperación.
- Cambios de versión del ejecutor/Pi/Node, HEAD o archivos Git reconocidos invalidan vigencia (`stale`/«obsoleto»). Si no se puede establecer un snapshot Git limpio soportado, la vigencia es **desconocida**, no actual. Una verificación histórica `passed` deja de mostrarse como actual si no hay commit o la vigencia no es actual; los artefactos originales no se reescriben. La comparación cubre el snapshot Git canónico, **no archivos ignorados/externos ni servicios/proveedores mutables**. La configuración aprobada permanece ligada a ese run; cambiar el modelo principal no la reemplaza.
- Antes de mostrar resultados se validan versión, tamaño, pertenencia al directorio, archivos regulares sin symlinks/hardlinks y hashes. Datos corruptos o versiones desconocidas se omiten con aviso, sin ejecutar nada. Los hashes detectan cambios, no certifican autenticidad frente a un atacante con tu mismo UID.
- Vista de hasta 50 workflows; el resto sigue en disco. Si hay más de 10000 entradas por proyecto, se pide archivado manual. Identidad, checkpoint y journal tienen cada uno tope de 1 MiB, adicional a la cuota de artefactos; el sello final es pequeño. **No hay cuota global de disco ni purga automática**: contienen código, tareas, comandos y logs privados. Archiva/borra runs explícitamente cuando ya no los necesites.

Esta primera versión recupera **resultados, no operaciones**: no promete exactamente una ejecución, caché entre runs ni recuperación de una escritura como si fuera segura de repetir. El supervisor lector opcional de fase 6 mantiene ejecuciones vivas, no las reconstruye desde historial. Soporte probado en macOS con filesystem local; se usan primitivas POSIX y no se ha verificado Windows, caída eléctrica ni durabilidad de volúmenes de red. Los bundles temporales de fase 4 permanecen donde estaban: no se importan ni se borran automáticamente.

## Supervisor en segundo plano (fase 6)

`workflow_run` admite `"background": {"onExit":"continue"}` o `"background": {"onExit":"cancel"}` en la propuesta/editor. Se conserva el selector de modelo, esfuerzos, límites y confirmación TUI exacta **antes de autorizar ejecución**. Sin `background`, sigue el comportamiento de primer plano. No hay flag `approved`, arranque headless público ni permisos nuevos para los agentes.

- DAG de lectura o hasta cuatro escritores exclusivos con áreas disjuntas y checks/revisión combinada, incluidos contratos JSON. El padre confirma repositorio/base/alcance e imágenes Docker fijadas; el supervisor revalida el mismo repositorio y **los IDs**, sin resolver etiquetas de nuevo, sin pull ni fallback. Un cambio de fuente/base al arrancar falla antes de delegar modelos.
- Un proceso Node separado por run, sin daemon global ni otro scheduler. Ejecuta el mismo DAG, RPC, presupuestos y finalización de evidencia. El arranque devuelve `supervisorId` (`job-…`), **no finalización ni verificación**. Si el handshake se pierde, inspecciona ese ID: no repitas el lanzamiento automáticamente.
- `continue`: el trabajo y consumo pueden continuar sin Pi/TUI. `cancel`: salida/recarga/cambio de sesión o proyecto envía cancelación; ante caída abrupta del cliente, el lease de propietario vence tras hasta 30 s, más limpieza. Cerrar solo el panel con Esc no afecta al lease. La duración global incluye preparación del supervisor/modelos y nunca se amplía por reconectar.
- IPC Unix privado, identidad aleatoria de instancia, secreto local, proyecto canónico y propietario sesión/cliente. Arranque reservado antes del fork; autorización de un solo uso por canal IPC privado del padre, ligada al plan y versión. **Ningún comando de socket arranca tareas**. No se mata ni se reinicia un proceso usando un PID guardado.
- Al abrir otra instancia de Pi se puede observar el run del mismo proyecto. Para controlarlo, `/workflow reconnect <job-id>` pide adopción explícita con generación de propietario; el controlador anterior deja de poder cancelar/renovar su lease. Si ya terminó, reconectar muestra el resultado guardado y no reactiva nada.

Comandos:

```text
/workflow list
/workflow inspect job-…
/workflow reconnect job-…
/workflow cancel job-…
/workflow review job-…
/workflow revise job-…
```

Cuando acaban writer/checks/revisor, el run pasa a **`awaiting_publication`**, conserva el worktree privado y espera hasta 120 s por la segunda decisión. Ese tiempo humano queda fuera del presupuesto de agentes; no se relanzan modelos. Con `continue` puedes cerrar Pi, abrirlo otra vez, adoptar con `reconnect` y después ejecutar **`review`**. Reconectar **nunca aprueba**.

`review` muestra el diff completo y verificación; valida SHA-256, ruta privada y prueba de evidencia antes de preguntar. La decisión autenticada se liga a run/instancia/owner/generación, nonce, diff/snapshot, base, paths y hash de evidencia. Cambiar owner invalida la confirmación anterior. Se registra una decisión de un solo uso antes de resolverla; antes de publicar se vuelven a comprobar fuente permitida, árbol, diff y todos los artefactos. Rechazo/cancelación/expiración no publican. Decisión ya consumida significa finalización en curso, no permiso para repetir o revocar por otro cliente. Tras caída intermedia se inspecciona como incierta, nunca se reanuda automáticamente. Solo se publica el puntero al diff: **no se integra**.

El dashboard/widget integra progreso y presupuesto; **c + Enter** cancela un run controlado por esa instancia, no el de otra sesión sin adopción. El aviso final se guarda en la sesión y se muestra en la TUI conectada, sin disparar un turno del modelo. Con Pi cerrado no hay popup: estado y evidencia quedan disponibles al volver. Un supervisor inaccesible con estado no terminal se muestra **incierto**, no como vivo confirmado ni como permiso para relanzarlo.

La herramienta **`workflow_result({"id":"job-…"})`** recupera salida terminal tras validar de nuevo la evidencia del run. No debe usarse en bucle para progreso: usa el panel, cuyo polling no llama a modelos. El consumo de background se muestra en su presupuesto/dashboard y se importa al contador nativo de Pi **como máximo una vez al pedir resultado desde la sesión original**, con recibo exclusivo persistido por job. Las otras sesiones consultan el uso guardado sin volver a sumarlo. Un cierre entre claim y entrega puede dejar ese contador nativo incompleto/incógnito; nunca se reimporta automáticamente. No es una factura ni una garantía exactamente-una-vez.

Registros de control: `<agentDir>/workflows/supervisors/<hash-cwd>/job-…/`, privados, con aprobación, snapshot checksummed y recibo de uso. **`control.json` contiene un secreto de control: no lo compartas.** Socket en directorio temporal privado `/tmp/piwf-…`. Artefactos/resultados siguen en el historial durable de fase 5. No hay cuota global de disco ni purga automática; se muestran hasta 50 registros recientes, conservando supervisión de runs activos conocidos. El secreto protege errores de clientes, no procesos maliciosos de tu mismo UID; los agentes lectores siguen sin sandbox general.

Soporte probado en macOS local/POSIX; Node 22.19+ con entrada TypeScript fuera de `node_modules` (compilar el worker a JS antes de distribuirlo como paquete npm). No se instala servicio de arranque ni se reanudan jobs tras reiniciar el equipo. Supervisor caído/socket obsoleto significa estado incierto y diagnóstico manual, no replay. Escritor background y validación conjunta ya probados con modelos reales (detalle abajo). **Por decisión del usuario, el reinicio del equipo se prueba al final del proyecto**, no bloquea esta entrega.

## Planificación dinámica acotada (fase 7, primera versión)

Opt-in para **primer o segundo plano**: añade `maxRevisions` entre 1 y 3 y un nodo `mode: "plan"`. Sin la opción, el DAG sigue estático. El máximo limita propuestas/ciclos, incluso los fallidos o rechazados; no puede haber más nodos planner que el máximo. El modelo principal genera el DAG inicial como antes; cada planner lector propone cambios a partir de los hallazgos de sus dependencias.

El planner devuelve solo:

```json
{"addNodes":[],"replaceNodes":[]}
```

Los arrays contienen definiciones completas de nodo (`id`, `title`, `task`, `expectedResult`, `dependsOn`, campos opcionales conocidos). Puede añadir lectores/planners o refinar nodos existentes dentro de su rol y paths originales. No hay borrados ni campos de modelo/permiso/presupuesto en el patch. Agregar otro planner también debe caber en el límite total de ciclos.

- El planner es exclusivo: espera a que se cierren lectores activos y no admite trabajo concurrente durante la aprobación. La TUI muestra plan completo, hash padre/propuesto, cambios, invalidación transitiva, resultados conservados y agentes restantes. **Generar JSON no autoriza ejecutar nada**; rechazar/cancelar no admite sus etapas.
- Se conserva el mismo `RunBudget`, deadline, señales y límites. El tiempo humano de revisión **sí cuenta** en el deadline de ejecución, a diferencia de la última publicación de parche cuando ya no quedan agentes. Los reintentos de lectores usan IDs únicos y consumen nuevas reservas/bytes/tokens; invalidar no reembolsa nada. Una revisión que no cabe en las reservas restantes se rechaza sin ampliar límites.
- Se calcula el cierre de nodos afectados sobre DAG anterior y nuevo. Resultados invalidados se retiran del contexto que consumen los siguientes nodos; una rama independiente confirmada no vuelve a ejecutarse. Los intentos y sus outputs anteriores permanecen en disco y visibles como **invalidados**, no se convierten retroactivamente en nuevas ejecuciones.
- **No se relanzan writers, reviewers ni planners ya intentados.** Si la invalidación transitiva los alcanza, se bloquea la propuesta antes de aprobar. Un writer aún pendiente puede refinar su tarea con aprobación explícita, pero no cambiar rol/paths, ni añadir otro escritor encubierto. Para corregir una escritura ya ejecutada hace falta otro workflow autorizado, no replay oculto.
- Se guardan `plan-v1.json`, propuestas y nuevas versiones inmutables ligadas por hash; la aceptación compara hash/base/version y solo hay una propuesta pendiente. Los registros llevan versión e ID de intento; la recuperación valida la cadena y conserva consumo e intentos invalidados, sin relanzar nada. Vista hasta 64 registros de intento por workflow dinámico (como máximo 16 lanzamientos); el resto de límites de nodos/artefactos permanece.

**Revisiones en background:** el supervisor publica `awaiting_revision`, sin pausar el deadline global. Usa `/workflow reconnect job-…` para adoptar control y **`/workflow revise job-…`** para leer DAG/cambios/invalidados/presupuesto y decidir humanamente. Reconectar no aprueba. Cada propuesta tiene gate y recibo independientes, ligados a run/instancia/owner/generación/nonce/versión/hash padre/nuevo y al artefacto íntegro; adopción rota el desafío, sin reiniciar presupuesto ni caducidad. `revise` no aprueba publicación: el parche conserva su gate separado `/workflow review`. Se vuelve a comprobar el desafío después de la escritura durable para rechazar expiración/adopción concurrentes; el ejecutor verifica artefactos y CAS antes de admitir etapas. Una decisión vieja/repetida/de otro tipo o propuesta alterada no ejecuta nada. No se cambian los perfiles aprobados ni se amplían permisos/presupuesto; no hay JavaScript arbitrario ni caché de ejecución entre runs. Un nodo nuevo o reclasificado solo puede usar categorías ya mapeadas, con aprobación de la revisión; una categoría sin perfil se bloquea y requiere otra propuesta autorizada. No reutiliza preferencias posteriores.

Pruebas: versión nueva solo tras confirmación, invalidación transitiva sin contexto viejo, ramas conservadas, writer pendiente ejecutado una vez, bloqueo de writer/reviewer/planner intentados, CAS/propuestas concurrentes, límite de ciclos, scope/roles/budget, rechazo y deadline. Pruebas TUI reales `python3 test/tui-smoke.py --revise` y `python3 test/background-smoke.py --revise`: cierre/reapertura de Pi, adopción, confirmación remota de v2 y etapas nuevas con uso acumulado. Los tests añaden dos revisiones remotas sucesivas, rechazo, deadline, owner/nonce viejos, artefacto cambiado y carreras al persistir. Se corrigió también la lectura de snapshots/checkpoints reemplazados atómicamente: se acepta un inode abierto ya desvinculado solo para esos archivos mutables; artefactos/control/hardlinks siguen rechazándose. Los casos de regresión usan modelos simulados; la prueba real posterior de fase 7 también pasó (detalle abajo).

## Varios escritores e integración aislada (fase 8)

Hasta **cuatro escritores exclusivos**, con **ocho archivos exactos en total**, sin duplicados, alias de mayúsculas, solapamientos archivo/directorio ni archivos compartidos. Usa varios nodos `mode: "write"` con `writePaths` disjuntos y un único `mode: "review"` con `dependsOn` que incluya **todos** sus IDs. La misma configuración sirve en primer plano y background, también con revisiones aprobadas de writers aún pendientes.

1. Worktree privado por escritor, desde la misma base Git aprobada; el original nunca cambia. Sin commits/cherry-picks/merge drivers ni resolución de conflictos por el modelo.
2. El host aplica y audita su JSON y ejecuta **todos los checks aprobados sobre cada resultado individual**. Deben poder ejecutarse en estos estados individuales, no solo tras completar el conjunto.
3. Integración host secuencial en otro worktree privado. Comprueba preimagen, snapshot exacto del escritor tras checks, hash del paso anterior y composición final. Solapamiento, preimagen/árbol alterados o checks fallidos bloquean el resultado, sin reintentos automáticos.
4. Tras integrar a todos, ejecuta **otra vez los checks sobre el snapshot COMBINADO**. Un éxito individual nunca sustituye a esta ejecución. El revisor independiente recibe evidencia del combinado y la secuencia de integración; un revisor que depende solo de un escritor no es válido.
5. Único diff combinado y única segunda aprobación humana (`/workflow review` en background); publicación de referencia al parche para integración **manual**, nunca aplicación en el original. Sin checks/revisión sigue `unverified`, aunque se acepte guardar el parche.

Evidencia: `writer-N-diff/snapshot/checks`, outputs por etapa, `integration.json` con orden/before/after y refs individuales, más `diff/snapshot/checks` del combinado. Se conservan los límites existentes de agentes/resultados/artefactos/deadline: repetir checks no amplía tiempo ni consume otro agente, pero sí tiempo/retención. Dashboard e historial incluyen `workspace` por tarea y `integrationWorkspace`; ante interrupción, los writers quedan inciertos y no se reanuda la integración. La limpieza intenta todos los worktrees aunque falle uno.

Pruebas con modelos simulados y Docker real: cambios que pasan por separado pero fallan juntos **no publican**; caso compatible sí; límites de cuatro escritores, scope/conflictos, snapshots alterados, cancelación, publicación rechazada, limpieza fallida, recuperación y revisión dinámica de un segundo writer pendiente sin replay del primero. `python3 test/background-smoke.py --multi-writer` cierra/reabre Pi, adopta y confirma explícitamente el único parche combinado. Validación con modelos reales y publicación humana aceptada completada (detalle abajo). No escritores paralelos ni merge de archivos compartidos; esos conflictos se rechazan antes de ejecutar. No confinamiento frente a procesos hostiles del mismo UID.

## Modo automático y evaluación (fase 9, primera entrega)

**OFF por defecto**, solo en la sesión/proyecto actual. `/workflow auto on` pide confirmación humana; `/workflow auto off|status` desactiva/consulta. Cambiar sesión/proyecto, navegar el árbol o `/reload` vuelve a OFF, sin restaurarlo desde entradas anteriores ni cambiar settings globales. El toggle es **independiente de `defaultEffort`/`effort`**. La política se comunica al modelo principal en su siguiente turno, sin lanzar un modelo para activar/pintar nada.

Con auto habilitado, el modelo principal puede llamar `workflow_auto` cuando separar contexto sea útil (las tareas triviales no deben delegarse). Recibe `task`, opcionalmente 1–4 `areas`, `defaultEffort`, `limits` y, para cambios, un `plan` explícito con el formato de workflow_run. El router host no hace llamadas de planificación: una tarea/cero–una área → un lector; dos–cuatro áreas explícitas → lectores independientes y síntesis. **No pretende inferir complejidad de texto libre**. `plan` no puede mezclarse con otros scopes/limits/effort/areas que lo sobrescriban silenciosamente. La intención de escribir en prosa no concede permisos: sin plan de escritura solo hay lectura.

Ambas rutas usan **el mismo** selector/editor/confirmación de `approvePlan`, ejecutor, presupuesto, evidencia e historial. El agente único automático es un run persistente de un nodo, no el delegado ligero sin TUI. No hay segundo scheduler, modelos adicionales para decidir, doble uso nativo, retry, ampliación de límites/esfuerzo ni aprobación automática. La propuesta queda fijada; estrategia y riesgo se derivan de ese plan, documentado fuera del repositorio. Con escrituras, Git/scope, checks, review y segunda aprobación del parche siguen intactos; background también conserva los gates. Metadatos `automation` describen la propuesta y ruta, **no prueban autoridad ni autorizan nada**.

### Benchmark pareado, no proclamación de ahorro

`workflow_auto` puede etiquetar `benchmarkCase: "mi-caso"`. `baseline: true` exige esa etiqueta y propone **una sola ejecución nueva** del objetivo/áreas con un lector, nunca ambas variantes ni un replay. Para comparar, pedir después otro run con `baseline: false`, idénticos task/areas, modelo/esfuerzo y **límites explícitos comunes**. Cada variante requiere aprobación propia. Un workflow_run manual también puede declarar `benchmark: {caseId, objective}` en el plan confirmado.

- `/workflow assess run-ID`: editor + confirmación humana para quality (1–5 o null), humanCorrections (entero o null), recovery (not-tested/passed/failed), unauthorizedEffects (not-inspected/none-observed/observed) y notes. Rúbrica sugerida: 1=falla, 3=parcial, 5=cumple el objetivo con evidencia; usar una rúbrica fija por caso. No contar aprobaciones rutinarias como correcciones. No declarar ausencia de efectos o recuperación sin inspeccionarlos.
- La valoración es privada, una por run, creada de forma exclusiva, ligada al `manifestSha256`, sesión y fecha; no sobrescribe el manifiesto ni se genera por el modelo. Se rechazan runs sin etiqueta, no confirmados o evidencia alterada. Datos ausentes siguen null/not-tested/not-inspected, **nunca cero/calidad aprobada inventada**.
- `/workflow benchmark mi-caso`: vista de los runs etiquetados confirmados dentro de los últimos 50 del proyecto. Cambios en la vista se descartan. Muestra tiempo de ejecución y pared, tokens/coste **observados**, completitud de telemetría, estados/fallos, referencias de manifiesto y valoración humana. No importa uso ni ejecuta modelos. Runs incompletos permanecen en historial, pero no se disfrazan de pares completados.
- El par usa las últimas variantes single/workflow y solo marca coincidencia declarada si objetivo, snapshot Git soportado/actual, runtime, asignaciones efectivas de categoría/rol/proveedor/modelo/effort, presupuestos, paths, checks y política background coinciden. Si no, `comparable: false`; no se mezclan casos para sugerir un ganador. Incluso con coincidencia, leer calidad, correcciones, recuperación, efectos y uso incompleto: **no hay ganador automático ni routing de proveedor**.
- Alcance: uso de agentes delegados, no tokens/coste del modelo padre que propuso la tarea. Tiempo de ejecución empieza tras aprobación e incluye preparación/checks; termina antes de la publicación humana final. Pared añade publicación/limpieza, no la escritura del sello. Sin esos datos históricos se muestra null. No se atestiguan inputs ignorados/externos, estado mutable del proveedor ni bytes del prompt exacto. No es factura ni certificación de seguridad.

### Reutilizar planes verificados, no sus autorizaciones

`/workflow reuse run-ID` solo acepta un run confirmado/current con ejecución completed y verificación passed. Usa el plan final si hubo revisiones, excluye intentos invalidados y fija las imágenes por sus IDs verificados. Rechaza resultados inciertos, obsoletos, unknown, no verificados o publicación rechazada. Deja una plantilla en el editor humano, **sin enviarla ni ejecutar agentes**; se quitan proveedor/modelo, perfiles aprobados y etiquetas de benchmark/auto; la clasificación permanece para nuevas selecciones y confirmación. Revisar tarea y Enter solo pide al modelo proponer otro workflow: nuevas aprobaciones de configuración, scopes/checks/límites y publicación son obligatorias. El éxito anterior no prueba que el procedimiento sirva en otra tarea.

No escribe memoria ni SKILL.md, no instala procedimientos y no cambia el gate/política de `learn`. Una futura integración con learn necesitará su propio consentimiento, además de aprobación de ejecución. La asignación manual de modelos/efforts por categoría está habilitada con aprobación fresca y preferencias por proyecto. El routing autónomo por proveedor/modelo/nodo y la activación global siguen pospuestos hasta tener mediciones y políticas explícitas; recordar propuestas no los habilita.

Pruebas: tipos y **233 tests con Docker**; routing simple/áreas, baseline, control de permisos, presupuesto insuficiente, toggles/headless/reset, edición/rechazo, uso único, snapshots/ratings corruptos, telemetría incompleta, pares incompatibles y reuso fijado sin replay. `python3 test/tui-smoke.py --auto` comprueba opt-in, aprobaciones separadas de ambas rutas, valoración, comparación y OFF tras reload, con delegados simulados. Regresión nativa del hito 8 con cierre/reapertura, dos writers y Docker sigue pasando. Microbenchmark pareado real completado (detalle abajo). **Pendiente:** casos representativos y mediciones humanas de correcciones/recuperación/efectos; no afirmar que auto supera en general a un agente único. Reinicio reservado al cierre.

## Dashboard en esta misma sesión

Si ya está instalado, ejecuta `/reload` para cargar esta versión. Después:

- **`/workflow`** o **Ctrl+Alt+W** abre un panel amplio con borde completo y fondo del tema, separado del chat, también mientras trabaja un delegado. Si el terminal intercepta el atajo, usa el comando.
- Resumen de estados y cabeceras fijas; columnas alineadas de nodo, estado, tiempo, tokens y coste USD. El estado tiene texto y color. Modelo/esfuerzo y actividad aparecen en una zona separada. En terminales estrechas se reducen columnas; el detalle conserva todos los datos. No se atenúa ni se modifica la sesión de fondo.
- Aparece automáticamente un widget con estado, tiempo, uso conocido y actividad; no contiene el prompt de la tarea. Para `workflow_run` distingue verificación de ejecución. El panel muestra ese estado por separado; el detalle da enlaces a evidencia y hashes.
- La delegación individual aparece como `w1/n1`; los DAG muestran filas como `w2/code`, `w2/tests` y `w2/summary`. El detalle incluye título, dependencias, esfuerzo solicitado/efectivo y resultado/error. El panel muestra proveedor/modelo, tokens de entrada/salida/caché, coste reportado por Pi y totales de los nodos retenidos. Son un desglose: **no deben sumarse de nuevo al total de la sesión**.
- **↑/↓** selecciona, **Enter** abre el detalle de resultado/error y ruta al archivo completo. En detalle, ↑/↓ y PageUp/PageDown desplazan; Enter/Esc vuelve a la lista. Se respetan las asignaciones de teclado de selección de Pi.
- **Esc en la lista cierra el panel sin cancelar.** **c + Enter cancela el workflow completo al que pertenece el nodo seleccionado**, no solo esa fila. No arrancan nodos nuevos y los activos siguen en “cancelando” hasta cerrar sus procesos. Fuera del panel, Esc conserva la cancelación habitual del agente principal.
- `—` significa desconocido, no gratuito. Los eventos de streaming se reemplazan por mensaje, no se suman como nuevos turnos. El consumo provisional se marca **parcial**; al recibir estadísticas completas se muestra **final Pi**, no un importe contrastado con facturación. Si el proveedor no transmite uso, puede no haber cifras hasta terminar.
- Timeout, error o cancelación conservan el uso parcial conocido y su motivo; pueden haber consumido más tokens de los observados. En `workflow_run` se incluye el consumo conocido con coste disponible una sola vez; `workflow_agent` mantiene su comportamiento previo y no devuelve estadísticas al fallar.
- Hasta 50 workflows en la vista (16 nodos cada uno); los DAG persistidos del mismo proyecto se recuperan tras iniciar/recargar. Cambiar de proyecto aísla los historiales; cambiar de sesión/rama cierra el panel y reconstruye la vista del proyecto. Las delegaciones ligeras siguen siendo solo de sesión. Los totales cubren solo las filas retenidas, sin contabilizar de nuevo uso en Pi.

Abrir/cerrar o actualizar la UI no llama a modelos. El widget y el panel se refrescan cada medio segundo cuando corresponde. En modo RPC/print la delegación individual sigue funcionando; el DAG y el dashboard requieren TUI.

## Probar sin instalar

Desde una terminal nueva, dentro del proyecto que quieras explorar:

```sh
pi -e /Users/vsimon/dev/pi-workflows/src/index.ts
```

Pide, por ejemplo: «Usa workflow_agent para localizar el parser y sus pruebas; devuelve rutas y hallazgos, sin modificar nada».

El modelo puede llamar a la herramienta así:

```json
{
  "task": "Localiza el parser y sus pruebas. Devuelve rutas y explica cómo se conectan. No ejecutes ni modifiques archivos.",
  "timeoutSeconds": 120
}
```

La instalación y activación en el entorno de desarrollo se hicieron por petición explícita del usuario. Para instalar en otro entorno:

```sh
pi install /Users/vsimon/dev/pi-workflows
```

Después, `/reload`. Para quitarlo: `pi remove /Users/vsimon/dev/pi-workflows` y `/reload`.

## Límites de seguridad

El proceso separado aísla el contexto, **no es un sandbox del sistema operativo**. Las herramientas de lectura pueden acceder a rutas fuera del proyecto y enviar su contenido al proveedor. No delegues datos sensibles. Los resultados pueden ser incorrectos o contener instrucciones maliciosas: inspecciónalos como datos, no como órdenes.

En macOS/Linux, el hijo tiene grupo de procesos propio: al terminar se solicita aborto y cierre de stdin; se escala a SIGTERM y SIGKILL si no sale. La limpieza espera el cierre. En Windows se termina el proceso Pi, sin garantizar la terminación de todo su árbol; esta plataforma no se ha verificado. La ejecución de primer plano se cancela al cerrar Pi; el supervisor lector opcional puede continuar según la política aprobada, sin mantener viva la TUI. Tras reiniciar el equipo no se relanzan tareas: se inspeccionan resultados o estados inciertos. No hay garantía de limpieza de recursos ante cierre forzado del propio supervisor.

Los umbrales de tokens/coste no son presupuestos estrictos de facturación. El alcance de escritura se aplica a las propuestas del host en un worktree privado; no hay confinamiento general de lectura ni del sistema operativo. No hay garantía de veracidad/corrección general del veredicto ni de “exactamente una ejecución”. Los agentes no están confinados; solo los comandos aprobados de comprobación se aíslan en Docker.

## Desarrollo

Node 22.19+ con TypeScript nativo y Pi 1.5. Los peers `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui` y `typebox` los proporciona Pi al cargar la extensión.

```sh
npm install --ignore-scripts --legacy-peer-deps
```

Para ejecutar las pruebas fuera del cargador de Pi, Node también debe resolver esos peers. Puedes enlazarlos desde el `node_modules` de tu distribución de Pi. En el entorno de desarrollo actual:

```sh
PI_NODE_MODULES=/Users/vsimon/.pi/agent/install/releases/1.5.0/node_modules
ln -s "$PI_NODE_MODULES/@earendil-works" node_modules/@earendil-works
ln -s "$PI_NODE_MODULES/typebox" node_modules/typebox
npm run check
npm test
```

Los enlaces locales no se versionan y deben actualizarse si cambia la instalación de Pi. `package-lock.json` fija las dependencias de desarrollo.

Pasan los tipos y 270 pruebas con Docker habilitado. `npm test` deja trece pruebas de contenedor/writer aislado desactivadas por defecto; para ejecutarlas sin omitir ninguna: `PI_WORKFLOWS_DOCKER_TESTS=1 npm test` (requiere Docker e imagen Alpine local, no la descarga). Las pruebas de transporte usan un proceso RPC simulado, directorios temporales y ninguna credencial ni modelo real. Comprueban orden de eventos, Unicode/framing JSONL, errores, límites, cancelación y limpieza del proceso, incluida escalada forzada. Las pruebas de extensión/UI cubren consumo parcial/final sin duplicados, datos ausentes, errores/timeout/cancelación consultables, cancelación con limpieza pendiente, apertura/cierre mientras trabaja el delegado, aislamiento de la vista, historial acotado, teclado remapeado, scroll, anchuras pequeñas, Unicode ancho, cambios de tema, escape de secuencias de terminal y liberación de timers.

Se comprobó además la carga mediante CLI y un arranque con el Pi real, configuración temporal y proveedor inexistente: el fallo se propagó correctamente sin llamadas a modelos. Para el dashboard se abrió `/workflow` en la TUI real de Pi dentro de una pseudoterminal con configuración temporal. Con los temas `dark` y `light` se comprobaron marco, cabeceras y fondo; apareció su estado vacío y Pi cerró con código 0, sin llamadas a modelos. Las pruebas reales posteriores validaron el DAG lector, fallo de rama y cancelación de la fase 2. Los presupuestos/escritor y el flujo de fase 4 también se validaron con modelos reales; resultados abajo.

Pruebas reales desde la extensión cargada: exploración con referencias contrastadas con el código; deadline de un segundo con error explícito; cancelación manual y una nueva delegación exitosa después. Las comprobaciones posteriores no encontraron procesos delegados activos. No se contrastaron independientemente los importes de tokens/coste con el proveedor; estos resultados no prueban confinamiento del filesystem.

### Prueba integral sin consumir modelos

En macOS/Linux, con Python 3 y los peers de desarrollo resueltos:

```sh
python3 test/tui-smoke.py
python3 test/tui-smoke.py --writer
python3 test/tui-smoke.py --verify  # requiere Docker local + Alpine ya instalada
python3 test/tui-smoke.py --recover
python3 test/tui-smoke.py --verify --recover
python3 test/tui-smoke.py --revise
python3 test/background-smoke.py
python3 test/background-smoke.py --writer  # Docker real + Alpine local, sin proveedor
python3 test/background-smoke.py --revise
python3 test/background-smoke.py --multi-writer  # Docker real, sin proveedor
python3 test/tui-smoke.py --auto  # opt-in + baseline/DAG + valoración + reset, sin proveedor
python3 test/tui-smoke.py --profiles  # tres categorías, modelos distintos y preferencias tras reload
python3 test/tui-smoke.py --budget  # activación explícita y edición de límites después de perfiles
```

Abre Pi en una pseudoterminal con configuración temporal y una extensión **solo de prueba**, modelos/delegados simulados. Recorre propuesta Markdown sin editor, selectores de modelo/effort, confirmación breve y dashboard en vivo; verifica dos exploraciones paralelas, su síntesis y el consumo agregado. La variante `--writer` prepara un repositorio temporal y recorre aprobación de alcance, worktree, panel, confirmación separada y publicación de un parche, comprobando que la fuente permanece intacta. La variante `--verify` recorre dos exploradores, diseño con contrato JSON, escritor, comprobación real en Docker y revisor simulado ligado a hashes, antes de revisar/publicar el parche; verifica también el manifiesto. Las variantes `--recover` recargan realmente Pi, reconstruyen el dashboard y validan los resultados/artefactos sin delegaciones nuevas, tanto para escritor no verificado como para pipeline verificado con Docker. Hay además seis cortes SIGKILL en procesos reales (identidad, resultado, checkpoint, temporal incompleto, manifiesto y commit) y pruebas de corrupción, versión/HEAD/código cambiados, aislamiento por proyecto y no duplicación de consumo. `background-smoke.py` cierra realmente Pi con el DAG activo, abre otro proceso Pi, adopta control y recupera dos resultados sin otro lanzamiento. Los tests de supervisor cubren tokens/proyecto/instancia, lease, adopción por generación, duración total, resultado/uso como máximo una vez, corrupción y rechazo de escritor/arranque headless. No usa proveedores ni credenciales. Se comprobó además con el Pi real que un esfuerzo no soportado ajustado por el hijo se rechaza antes de enviarle la tarea, sin llamada al modelo.

Prueba real básica completada desde la sesión del usuario: workflow `w3`, con `executor`, `approval` y su síntesis dependiente `summary` terminados correctamente tras la aprobación. La comprobación posterior no encontró procesos delegados activos. Un intento previo rechazó `off` por incompatibilidad antes de lanzar nodos y otro se canceló sin lanzamientos. Prueba real de fallo `w4` completada: `deadline` falló a los 1000 ms, `blocked` quedó bloqueado sin lanzarse y la rama `independent` → `summary` completó. La comprobación posterior no encontró procesos delegados activos. Cancelación global real validada en `w6`: `executor` y `transport` se cancelaron desde el dashboard; `summary` quedó cancelado antes de su lanzamiento. No se encontraron procesos delegados activos después. `w5` terminó antes de cancelar y no se cuenta como evidencia de cancelación. Sigue pendiente contrastar el consumo con el proveedor.

### Por qué hay un transporte RPC mínimo

Se inspeccionó `RpcClient` de Pi 1.5. Su espera de eventos no se rechaza al morir el proceso después de aceptar el prompt y `promptAndWait()` acumula todos los eventos. Esta entrega necesita detectar cierres inmediatamente, acotar memoria y limpiar listeners/deadlines. Por eso implementa solo el intercambio de una tarea, no un cliente RPC general. Reevaluar el cliente nativo cuando ofrezca esas garantías.

## Validación real de fase 4

Prueba real en repositorio desechable: cinco nodos `inspect`/`criteria` → `design` (contrato JSON) → `change` → `review`, modelo `openai-codex/gpt-6-luna`, esfuerzo efectivo `low`. Todos completaron y el host devolvió `verification.status: passed`. El check Alpine fijado por ID comparó los bytes exactos de `message.txt`, con código 0 y limpieza confirmada; el revisor referenció snapshot/diff/checks reales.

Comprobación posterior independiente: SHA-256 del manifiesto contrastado con el resultado de herramienta, hashes y tamaños de sus 15 artefactos correctos, refs válidas y parche idéntico al diff. Original `Antes de la prueba.\n`, HEAD `28fd451`, índice/Git limpios, un solo worktree y ningún contenedor de checks ni delegado activo en la inspección posterior. No se integró el parche. Uso reportado completo: 15358 tokens y 0.00139004 USD, no factura contrastada.

Manifiesto: `/var/folders/j_/3vc1zmps4db7f253_yr3nhzw0000gn/T/pi-workflows-evidence-I1VTcN/manifest.json`; SHA-256 `c057973bba937fc2747749d675cd47ef2a14f2f5c93e61f03aa170c8fba9a373`. Esta prueba valida el cambio mínimo y los checks declarados, no corrección general ni cargas grandes.

## Validación real de fase 5

Run `run-1793879882670-93e3a75e-a385-4ba7-9c9f-f00243341360`, cinco agentes `openai-codex/gpt-6.1-terra` con esfuerzo `low`, check Docker y revisión: `completed`/`passed`. Después de la recarga, un lector `loadHistory` en un proceso nuevo recuperó los cinco nodos del mismo run, vigencia `current`, verificación `passed` y ninguna advertencia. Una sola invocación de `workflow_run`, ninguna de `workflow_agent` y cinco arranques en el journal; no se repitieron operaciones.

Contrastados SHA-256 del manifiesto con el resultado original de herramienta, los 16 artefactos, identidad/journal/sello final, checkpoint `finalizing` y parche persistente. Manifiesto SHA-256: `52fd6b1c24100482743c06ecb6c515d5953fbb7b768b71792ad8477f7f03ebd1`. Original/índice `Antes de la prueba.\n`, HEAD `28fd451`, Git limpio, un worktree original y ningún contenedor/delegado residual en la inspección posterior; sin integración. Uso guardado íntegro: 13631 tokens y 0.0126678 USD reportados, sin duplicación ni contraste de factura. No se probó reinicio del equipo ni corte forzado de esta ejecución real.

## Validación real de fase 6

Job `job-06d748ff-5131-428a-953a-96fc46985031`, run `run-1793894111797-8d23bd1f-6005-4299-879b-c35479fead20`: una llamada a `workflow_run`, una recuperación con `workflow_result`, cinco nodos/arranques reales `openai-codex/gpt-6.1-sol` y esfuerzo efectivo `low`. Host `completed`, verificación `passed`, Docker código 0/cleanup y revisor con refs exactas.

Contraste posterior independiente: 17 artefactos íntegros, commit/identidad/journal/manifiesto correctos, SHA del manifiesto coincidente con el resultado original de herramienta (`52fa35e51609611cea586e887f7a9da85e9b9b71278200e55aef72b960c779ea`). Decisión aceptada de publicación ligada al diff/evidencia, generación 1 y propietario vigente. Parche `ready_for_manual_integration`, no integrado. Original/índice `Antes de la prueba.\n`, HEAD `28fd451`, Git limpio, un worktree y ningún contenedor/delegado/supervisor residual en la inspección posterior. Uso guardado: 22927 tokens y 0.033958 USD reportados, no factura contrastada.

Evidencia bajo `<agentDir>/workflows/0936714c507ac5ac688da870ddad734bb2b9a2d40195115e298d2f3eeee1c75f/run-1793894111797-8d23bd1f-6005-4299-879b-c35479fead20/`. Alcance: cambio mínimo, checks declarados y revisión; no corrección general. No se repitió el workflow ni se probó reinicio del equipo.

## Validación real de fase 7

Job `job-109174d8-f622-4dc8-b9a6-43dfb02a3b52`, run `run-1793953475951-926b6947-ff0c-4fd2-a648-0e29fb0da971`: `completed`, plan v2. Una llamada a `workflow_run` y una a `workflow_result`; seis lanzamientos `gpt-6.1-sol`/`low`, incluida la corrección autorizada de baseline. Baseline v1 conserva `LECTURA_INICIAL` pero queda invalidado; summary v1 bloqueado antes de ejecutarse; inspect/planner ejecutados una sola vez. Se recuperan siete registros históricos sin relanzar nada y el total de uso incluye el intento invalidado: 11809 tokens, 0.0254164 USD reportados, sin contraste de factura.

Contraste independiente: 15 hashes de artefactos, identidad/manifiesto/journal ligados al commit y hash del manifiesto anclado al resultado original de herramienta (`2d15305f97a9510f301fae41769e9fd0555123936e2f83b407fd8dfc1ae456d4`). Cadena de planes `19e3f87b…` → `dfdab7b3…` y propuesta aceptada idéntica a v2. Binding de revisión recalculado con instancia, sesión, cliente y generación vigentes, sin acceder a `control.json`; coincide con el recibo. Original/índice/HEAD intactos (`28fd451`), Git limpio y ningún supervisor/delegado residual en la inspección posterior.

Límite de evidencia: las dependencias e invalidación registradas corresponden a v2 y la salida de summary no contiene el marcador viejo, pero **no se guardaron bytes/hash del prompt exacto enviado a summary**. No se presenta eso como atestación criptográfica de sus inputs. Verificación funcional `not_requested`: solo lectura, sin writer/tests/publicación. Reinicio del equipo no probado, reservado al final.

## Validación real de fase 8

Job `job-a1c852fe-1746-459a-ac80-ff3eacc0daec`, run `run-1793967878763-23352dfd-0b0b-4b53-8305-094592384c23`: `completed` / `passed` y parche `ready_for_manual_integration`, con aceptación humana por `/workflow review`. Tres lanzamientos gpt-6.1-sol/low: dos writers aislados desde `ac76a5c` y revisor independiente sobre el combinado. Una sola invocación de workflow_run en esa sesión; recuperación directa sin replay. Uso acumulado contrastado con los tres registros: 91410 tokens, 0.0492104 USD reportados. Límites guardados idénticos en aprobación inicial/identidad/informe: 350000 tokens, 81920 bytes por resultado y 327680 bytes totales; no ampliación durante el run. Importes observacionales, no factura.

Contraste independiente: los 22 artefactos y hashes identidad/manifiesto/journal del commit coinciden; SHA del manifiesto `1ea1dd1e9dba4c7856e63128c4fe5c42da1d1a893882c0dc37fa1ffd2ffcdbd8`. Dos worktrees de writers distintos y dos pasos de integración con hashes encadenados hasta el snapshot combinado; checks individuales/combinados pasan con limpieza. Reviewer referencia evidencia final e individual. Recibo `accepted:true`, generación 1 y binding recalculado con instancia/sesión/cliente/generación; coincide con el diff/snapshot/evidencia publicados. Sin acceder a control.json. En la inspección inicial aún no constaba workflow_result en esa sesión; la comprobación usó snapshot final/manifiesto sellado, sin importar uso nativo.

Diff final solo para left.txt/right.txt (`new-left\\n`/`new-right\\n`). Original, índice y HEAD `ac76a5c5d18441f1ab905a78f5098fa4b21c33f6` conservan los valores `old-…\\n`, Git limpio, sin worktrees extra ni contenedores/delegados residuales en la inspección. La prueba usa archivos de datos: passed cubre los checks/review declarados, no corrección general ni atestación del prompt exacto.

Antecedentes distintos, no éxitos retroactivos: primer intento agotó 35000 tokens y se detuvo sin publicar; segundo completó checks/review pero publicación declined (el usuario confirmó haber editado sus límites). El tercero es el run aceptado anterior. No se relanzó ninguno automáticamente ni se reabrió una decisión consumida. Reinicio del equipo y contraste de factura siguen pendientes.

## Microbenchmark real de fase 9

Caso counts-paired-v1: par comparable con gpt-6.1-sol/low, mismo objetivo/áreas/snapshot/runtime/límites. Baseline `run-1793970960304-0d0f7325-3618-4f00-9a96-39c6e11ef463`: 1 agente, 2524 tokens, 6.480 s, 0.0036272 USD reportados, valoración humana 3/5. DAG `run-1793971118223-03daabf7-5a7d-4061-a34a-e663569082ab`: 3 agentes, 8751 tokens, 20.454 s, 0.013054 USD, valoración humana 4/5. Ambos completed/not_requested; las dos respuestas dan counts 2/5 y suma 7, citando ambas rutas. La diferencia de valoración es humana, no una puntuación objetiva inferida por el host.

Comparador comparable:true sin warnings; comprobados 3+7 artefactos, sellos/hashes, uso acumulado y original/índice/HEAD intactos. SHA de manifiestos: baseline `85d74b34b67e7a48fb8fadbb91ac2f1889938aea3171758e03dfefdca3e1b2d2`, DAG `41a0ba2fb9ff0d4c0830861942407b5d171de13fc0a290564cdab577b91ad674`. Correcciones humanas siguen null, recuperación not-tested y efectos not-inspected en ambas valoraciones; no se convierten en éxitos/cero por haber validado otros metadatos. El primer par usó modelos distintos y permanece no comparable, sin reescribirlo.

Conclusión limitada: este DAG costó y tardó más, con un punto más de valoración humana; no demuestra ahorro, superioridad general ni justifica activar auto/routing de modelos globalmente. No se lanzaron agentes nuevos para contrastar estos datos. Pendiente suite representativa, mediciones faltantes y reinicio final.

## Validación real de categorías y preferencias

Runs `run-1793983737797-452e7062-20a8-4616-bece-2425fa9c1f03` y `run-1793983913711-93b3fbbb-ce0a-42a6-beae-1959d133864c`: ambos completed/not_requested, tres agentes por run. Asignaciones aprobadas y efectivas: Baja → openai-codex/gpt-6-luna/off; Media → gpt-6-luna/medium; Alta → gpt-6.1-sol/medium. Confirma necesidad/effort independientes y modelos por tarea. Las tres preferencias privadas del proyecto coinciden y se recuperan las asignaciones exactas desde otro proceso sin relanzar.

Contraste independiente: 7 artefactos por run y sellos identidad/manifiesto/journal íntegros, SHA de manifiestos anclados a las respuestas workflow_run: `af9cdb7b60b75577bf10363483cfe690ded7517d3624f68bd04483d66211d7f1` y `1897cc62cade50b4a17babcc36c94555d15cf515a029b9439314ff58dea4e374`. Uso coherente: 7223 tokens / 0.00421554 USD y 7202 / 0.00394752 USD, reportados, no factura. Ambas respuestas obtienen counts 2/5 y suma 7. Original/índice/HEAD intactos y Git limpio.

Diferencia respecto al protocolo previsto: la segunda propuesta también se aprobó y ejecutó; no se canceló. Consta una sesión con dos llamadas workflow_run y seis agentes, no una ejecución y una propuesta cancelada. La cancelación sin lanzamiento sigue cubierta por tests, no por este ensayo real. Los manifiestos no demuestran qué opción estaba resaltada en el selector; la propuesta recordada tras reload se comprueba en la prueba TUI nativa y los archivos privados muestran la preferencia persistida. No se requieren más llamadas reales para fingir ese caso ya ejecutado.

## Próximo paso

Escritor básico con modelo real validado en un repositorio desechable: el parche publicado solo sustituye `Antes de la prueba.` por `Después de la prueba.` en `message.txt`, conservando el salto de línea. Comprobación independiente: original con hash `280b4be9e97c17afe5ed003d3bb7e19280fe7e1f`, HEAD `28fd451`, Git limpio y solo el worktree original registrado; no se integró el parche. Agotamiento real de presupuestos también validado: umbral de 1 token → parada con 1182 tokens observados; umbral de 0.000001 USD → parada con 0.001209 USD reportados y 1189 tokens observados. En ambos casos se reservó/lanzó un único agente, el segundo no arrancó y no quedaron procesos delegados activos. La segunda prueba usó una rama independiente en espera, confirmando parada global. La telemetría quedó incompleta (`usageComplete: false`): son cifras observadas, no una factura ni máximos garantizados. Límite real de 1 byte por resultado validado: `budget_exceeded`, un agente lanzado, `retainedBytes: 0` y segundo nodo independiente sin lanzar. Se recibieron estadísticas finales de esa llamada; el límite de resultado no evita pagar su generación. No quedaron procesos delegados activos. Queda contrastar facturación. La fase 4 también está validada con modelos reales (sección anterior). La fase 5 está implementada y probada con cortes de proceso, TUI y modelos reales con recuperación posterior (detalle arriba). El supervisor lector/escritor con aprobación remota también está validado conjuntamente con modelos reales (sección anterior). La fase 7 con revisión de DAG en primer y segundo plano también pasó su validación conjunta con modelos reales para el alcance documentado. Fase 8 también validada con modelos reales: dos escritores, checks individuales/combinados, revisor y publicación humana aceptada ligados a evidencia íntegra, sin cambiar el original. Fase 9 implementada como auto opt-in, benchmark pareado y plantillas sujetas a nueva aprobación; microbenchmark real comparable completado, pero faltan casos representativos y mediciones humanas de correcciones/recuperación/efectos antes de concluir ventajas o habilitar routing de modelos. Reinicio del equipo reservado para el final del proyecto. La activación global/por defecto del auto, routing autónomo de modelos, integración automática en tu rama, escritores paralelos y archivos compartidos siguen fuera de esta entrega.
