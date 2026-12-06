# Veritheo - Bot Asistente Teológico

Un bot de Telegram que responde preguntas teológicas con imparcialidad y verdad.

## Comandos Disponibles

- `/start` - Mensaje de bienvenida
- `/ask` - Pregunta lo que quieras en el chat privado
  - En chat privado también puedes escribir tu pregunta directamente sin usar el comando
- `/ask_group` - Pregunta en el grupo tomando como contexto los mensajes anteriores
- `/help` - Lo que necesitas saber para utilizar este bot
- `/persona` - Consulta o cambia la postura teológica en el chat privado
- `/persona <valor>` - Activa una postura, por ejemplo `/persona metodista_wesleyana` o `/persona arriana`
- `/verify` - Responde a un mensaje para verificar su contenido y citar posibles errores
- `/roast` - Refuta un argumento usando los mejores contraargumentos del espectro teológico contrario

## Instalación

```bash
bun install
```

## Configuración

1. Copia `.env.example` a `.env`
2. Agrega tu token de bot de Telegram desde [@BotFather](https://t.me/BotFather)
3. Si configuras `CHANNEL_LOGS_ID`, el bot envía cada día una copia comprimida de `veritheo.sqlite` a ese canal. Usa `DATABASE_BACKUP_HOUR_UTC` para elegir la hora UTC (el valor por defecto es `3`). La API en la nube de Telegram rechaza archivos de más de 50 MB. Si la copia supera ese tamaño, define `TELEGRAM_API_ROOT=http://localhost:8081` para subirla por un servidor local de Bot API (`telegram-bot-api --local`), que acepta hasta 2000 MB.
4. Configura `GOOGLE_GENERATIVE_AI_API_KEY` con una clave de [Google AI Studio](https://aistudio.google.com/apikey). El bot usa esta clave para Gemini Decisions y para generar respuestas con Gemini. El filtro contra inyección está activo por defecto. Usa `on` o `active` para activar las demás funciones con flag. El bot aún lee los flags `TYPESAFE_*` existentes si falta el flag `GEMINI_DECISIONS_*` correspondiente.

Los flags disponibles aparecen en [`.env.example`](.env.example). `GEMINI_DECISIONS_SPAM_GUARD` revisa los mensajes privados. Si detecta spam comercial, bloquea al usuario y guarda el bloqueo en la tabla `banned_users`.

El bot revisa las peticiones dirigidas a él y guarda un registro de los intentos detectados en SQLite. El filtro local detecta solicitudes directas de ejecutar comandos o consultar el servidor. Gemini Decisions cuenta un intento si estima una probabilidad de inyección de al menos 0.95. Tres mensajes distintos en 24 horas bloquean al usuario en Veritheo durante siete días. El bloqueo vence automáticamente y solo afecta al bot.

`GEMINI_DECISIONS_PROMPT_INJECTION_GUARD=off` desactiva la revisión con Gemini. El filtro local y los bloqueos vigentes siguen activos.

El enrutamiento de respuestas está siempre activo. [Gemini Decisions](https://ai.google.dev/gemini-api/docs/decisions-api) clasifica las respuestas a mensajes conversacionales del bot y mide su complejidad en una llamada. Si la categoría permite responder pero su confianza es menor a `0.65`, el bot usa la estrategia general. Si Gemini Decisions falla, el bot continúa con el flujo normal de mensajes.

Para respuestas sencillas, el bot usa Gemini 3.8 Flash sin búsqueda web y con un límite de 400 tokens. Para respuestas complejas o de complejidad incierta, usa Gemini 4 Hydrogen. Si falla la generación con Gemini, Grok conserva el mismo nivel de respuesta.

## Antigravity

Veritheo puede usar Antigravity primero para generar texto, buscar en la web y clasificar mensajes. Instala la CLI oficial e inicia sesión con `agy acp --login` en la cuenta del proceso del bot. Configura `ANTIGRAVITY_ACP_PATH` con la ruta absoluta a `agy`. Si la variable está vacía, el bot usa la API directamente.

Usa una cuenta personal con Google AI Pro y desactiva `Use AI Credits` en la CLI. Así, al agotarse la cuota, Antigravity puede devolver el error y Veritheo pasa a la API. Google documenta ACP para clientes compatibles. Confirma la cobertura del uso como bot y revisa las opciones de privacidad antes de activarlo.

Las respuestas de Antigravity se entregan al completar el turno. Si el servicio falla, se agota la cuota o la respuesta no cumple el formato, Veritheo usa la API de esa operación. Para búsquedas, Veritheo exige que la herramienta termine y que el resultado incluya enlaces. Los límites de espera son 60 segundos para respuestas con búsqueda web, 30 segundos para respuestas sin búsqueda y 8 segundos para clasificación.

Para respuestas rápidas y clasificaciones, el puente prefiere Flash si está disponible y Hydrogen con razonamiento bajo en su lugar. Para las demás respuestas, prefiere Hydrogen con razonamiento medio. La API conserva los modelos configurados en Veritheo.

El bot mantiene los filtros locales y los umbrales de clasificación. Antigravity estima las probabilidades con un modelo generativo. Verifica esas estimaciones con casos representativos antes de activar la moderación.

## Consumo de modelos

La tabla `llm_token_usage` guarda el uso de Antigravity, Gemini, Gemini Decisions y Grok. Solo guarda métricas. Un valor `NULL` indica que el proveedor o el SDK no informó ese dato. ACP informa uso de contexto, por lo que sus conteos por llamada quedan en `NULL`. Los tokens de caché ya están incluidos en la entrada. Los tokens de razonamiento ya están incluidos en la salida. Si Gemini divide una generación en varias respuestas, el SDK suma el uso en una fila.

Esta consulta muestra el mes actual en UTC. Ejecútala en `sqlite3 -readonly veritheo.sqlite`.

```sql
SELECT provider, model, service_tier, COUNT(*) AS calls,
       COUNT(input_tokens) AS calls_with_input_usage,
       SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
       SUM(cached_input_tokens) AS cached_input_tokens,
       SUM(tool_input_tokens) AS tool_input_tokens,
       SUM(google_search_queries) AS google_search_queries
FROM llm_token_usage
WHERE recorded_at >= unixepoch('now', 'start of month')
GROUP BY provider, model, service_tier;
```

## Ejecución

```bash
bun run index.ts
```

Construido con TypeScript, Bun, y [grammy](https://grammy.dev/).
