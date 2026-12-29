// The public page at the root of targetworkflows.com, for visitors who are not signed in.
//
// Every text is written once, here, as T(es, en). renderLandingPage({ lang }) returns the
// page in one language only; the other language is never sent. To change a text, change
// its T(...) call. Styles are in assets/page.css; the browser script is assets/page.js.
// No build step: the server calls renderLandingPage() for each request.
import { ACCESS_FIELDS, HONEYPOT_FIELD } from './assets/access-rules.mjs';
import { LANGUAGE_COOKIE } from './lang.mjs';

export const DEFAULT_BASE_URL = 'https://targetworkflows.com';
export const ASSETS_PATH = '/landing/assets';
export const REPO_URL = 'https://github.com/EnmaSuamkf/target';
export const SERVER_REPO_URL = 'https://github.com/EnmaSuamkf/target-server';
export const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;
export const CONTRIBUTING_URL = `${REPO_URL}/blob/main/CONTRIBUTING.md`;

/** The privacy text under the access form, exactly as approved. */
export const PRIVACY_TEXT = {
  es: 'Usamos estos datos solo para responderte. Llegan por correo al equipo de Target a través de Resend y no se guardan en la base de datos del servidor. Para evitar abusos contamos los envíos de cada conexión durante una hora, sin guardar la dirección.',
  en: "We only use this data to reply to you. It reaches the Target team by email through Resend and is not stored in the server's database. To prevent abuse we count the requests from each connection for one hour, without storing the address.",
};

/**
 * The HTML of the public page in one language.
 * `baseUrl` is the public address of this server (canonical, hreflang and Open Graph
 * links are built from it). `collect`, when given an array, receives every [es, en]
 * pair the page uses, so tests can check that both languages are complete.
 */
export function renderLandingPage({ lang = 'es', baseUrl = DEFAULT_BASE_URL, collect = null } = {}) {
  const L = lang === 'en' ? 'en' : 'es';
  const base = String(baseUrl).replace(/\/+$/, '');
  const T = (es, en) => {
    if (collect) collect.push([es, en]);
    return L === 'en' ? en : es;
  };
  const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');

  const shot = (file, rect, alt, caption, { cls = '', eager = false } = {}) => `
<figure class="shot ${cls}" style="--sx:${rect[0]};--sy:${rect[1]};--sw:${rect[2]};--sh:${rect[3]}">
  <a class="crop" href="${ASSETS_PATH}/img/${file}" target="_blank" rel="noopener"><img src="${ASSETS_PATH}/img/${file}" alt="${attr(alt)}" width="1440" height="900"${eager ? '' : ' loading="lazy"'} decoding="async"></a>
  <figcaption>${caption}</figcaption>
</figure>`;

  const node = (kind, n, name, kindText) =>
    `<li class="node" data-kind="${kind}" data-state="done"><div class="node-top"><span class="node-n">${n}</span><span class="pill">done</span></div><div class="node-name">${name}</div><div class="node-kind">${kindText}</div></li>`;

  // Texts the browser script needs: the form's messages and the replay of the run.
  const pageTitle = T('Target y target-server', 'Target and target-server');
  const pageDescription = T(
    'Target convierte el trabajo con agentes de código en workflows de pasos verificados. target-server reúne en un panel lo que hacen todos los hubs de tu equipo.',
    'Target turns coding-agent work into workflows of verified steps. target-server gathers in one dashboard what every hub in your team does.'
  );
  const ogImageAlt = T(
    'Página All workflows del hub: un Target con su planner en ejecución y los workflows de cada milestone en orden',
    'The hub’s All workflows page: a Target with its planner running and each milestone’s workflows in order'
  );
  const tooLong = (field) => {
    const max = ACCESS_FIELDS[field].max;
    return T(`Usa como máximo ${max} caracteres.`, `Use at most ${max} characters.`);
  };
  const lineMessage = T(
    'Quita los saltos de línea y los caracteres de control.',
    'Remove line breaks and control characters.'
  );
  const form = {
    fields: {
      name: {
        required: T('Escribe tu nombre.', 'Enter your name.'),
        tooLong: tooLong('name'),
        invalid: lineMessage,
      },
      business: {
        required: T('Escribe la empresa o el equipo.', 'Enter the company or team.'),
        tooLong: tooLong('business'),
        invalid: lineMessage,
      },
      email: {
        required: T('Escribe tu correo.', 'Enter your email address.'),
        tooLong: tooLong('email'),
        invalid: T('Revisa el correo: debe tener la forma nombre@dominio.', 'Check the address: it must look like name@domain.'),
      },
      phone: {
        tooLong: tooLong('phone'),
        invalid: T(
          'Revisa el teléfono: solo cifras, espacios y los signos + ( ) . -, con al menos seis cifras.',
          'Check the phone number: only digits, spaces and the signs + ( ) . -, with at least six digits.'
        ),
      },
      use: {
        required: T('Cuéntanos en pocas palabras qué quieres construir.', 'Tell us briefly what you want to build.'),
        tooLong: tooLong('use'),
        invalid: T('Quita los caracteres de control.', 'Remove the control characters.'),
      },
    },
    server: {
      visitor_limit: T(
        'Has enviado varias solicitudes desde esta conexión. Vuelve a intentarlo dentro de una hora. Tu texto sigue aquí.',
        'You have sent several requests from this connection. Try again within an hour. Your text is still here.'
      ),
      daily_limit: T(
        'El servidor ha llegado hoy a su límite de solicitudes. Vuelve a intentarlo mañana. Tu texto sigue aquí.',
        'The server has reached its request limit for today. Try again tomorrow. Your text is still here.'
      ),
      unavailable: T(
        'No podemos enviar la solicitud ahora. Vuelve a intentarlo más tarde. Tu texto sigue aquí.',
        'We cannot send the request right now. Try again later. Your text is still here.'
      ),
      network: T(
        'No hay conexión con el servidor. Revisa tu conexión y envía otra vez. Tu texto sigue aquí.',
        'There is no connection to the server. Check your connection and send it again. Your text is still here.'
      ),
      generic: T(
        'No se pudo enviar la solicitud. Inténtalo de nuevo. Tu texto sigue aquí.',
        'The request could not be sent. Try again. Your text is still here.'
      ),
    },
    check: T('Revisa los campos marcados.', 'Check the highlighted fields.'),
    sending: T('Enviando…', 'Sending…'),
    sent: T(
      'Gracias. Hemos recibido tu solicitud y te responderemos a {email}.',
      'Thank you. We have received your request and will reply to {email}.'
    ),
  };

  const P = T(' · pipeline: lo ejecuta el hub, sin agente ni tokens', ' · pipeline: the hub runs it, no agent, no tokens');
  // [node index, state, ms to hold, text for the run line or null]
  const replay = [
    [0, 'running', 800, T('Contexto: el trasfondo que hereda cada paso', 'Context: the background every step inherits')], [0, 'done', 0, null],
    [1, 'running', 900, `git-checkout-base${P}`], [1, 'done', 0, null],
    [2, 'running', 800, `npm-install${P}`], [2, 'done', 0, null],
    [3, 'running', 1300, T('Desarrollo · el agente del workflow, Claude Haiku', 'Development · the workflow’s agent, Claude Haiku')],
    [3, 'judging', 1100, T('El resultado se evalúa contra los criterios de aceptación', 'The result is checked against the acceptance criteria')], [3, 'done', 0, null],
    [4, 'running', 1000, `npm-test${P}`], [4, 'done', 0, null],
    [5, 'running', 900, T('git-pr · abre el pull request y espera a CI', 'git-pr · opens the pull request and waits for CI')], [5, 'done', 0, null],
    [6, 'running', 1500, T('R1 Code review · sesión aparte, OpenAI Codex: 7 comentarios en el PR', 'R1 Code review · a session of its own, OpenAI Codex: 7 comments on the PR')], [6, 'done', 0, null],
    [7, 'running', 1200, T('R2 · el agente corrige, hace push y responde a cada comentario', 'R2 · the agent fixes, pushes and replies to each comment')], [7, 'done', 0, null],
    [8, 'running', 1100, T('QA en navegador', 'Browser QA')],
    [8, 'failed', 1200, T('Rechazado, y no quedan reintentos', 'Rejected, and no retries left')],
    [8, 'recovering', 1700, T('Failure recovery · Claude Opus reescribe el paso, nunca el código', 'Failure recovery · Claude Opus rewrites the step, never the code')],
    [8, 'running', 1100, T('El workflow se relanza en su misma conversación', 'The workflow relaunches in its own conversation')], [8, 'done', 0, null],
    [9, 'running', 900, `git-merge${P}`],
    [9, 'done', 3200, T('33/33 pasos · workflow completado', '33/33 steps · workflow completed')],
  ];

  const pageData = { lang: L, cookie: LANGUAGE_COOKIE, form, replay };
  const pageDataJson = JSON.stringify(pageData).replace(/</g, '\\u003c');

  const honeypotLabel = T('Sitio web', 'Website');
  const privacy = T(PRIVACY_TEXT.es, PRIVACY_TEXT.en);
  const langLink = (code, label) =>
    `<a href="/?lang=${code}" hreflang="${code}" lang="${code}" data-lang-choice="${code}"${L === code ? ' aria-current="true"' : ''}>${label}</a>`;

  return `<!doctype html>
<html lang="${L}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle}</title>
<meta name="description" content="${attr(pageDescription)}">
<link rel="canonical" href="${base}/">
<link rel="alternate" hreflang="es" href="${base}/?lang=es">
<link rel="alternate" hreflang="en" href="${base}/?lang=en">
<link rel="alternate" hreflang="x-default" href="${base}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Target">
<meta property="og:locale" content="${L === 'en' ? 'en_US' : 'es_ES'}">
<meta property="og:title" content="${attr(pageTitle)}">
<meta property="og:description" content="${attr(pageDescription)}">
<meta property="og:url" content="${base}/">
<meta property="og:image" content="${base}${ASSETS_PATH}/img/all-workflows.webp">
<meta property="og:image:alt" content="${attr(ogImageAlt)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 26 26'%3E%3Ccircle cx='13' cy='13' r='11.5' fill='none' stroke='%234f46e5' stroke-width='2.4'/%3E%3Ccircle cx='13' cy='13' r='6.2' fill='none' stroke='%234f46e5' stroke-width='2.4'/%3E%3Ccircle cx='13' cy='13' r='2.2' fill='%234f46e5'/%3E%3C/svg%3E">
<link rel="stylesheet" href="${ASSETS_PATH}/fonts/fonts.css">
<link rel="stylesheet" href="${ASSETS_PATH}/page.css">
<script>document.documentElement.classList.add('js')</script>
</head>
<body>
<a class="skip" href="#top">${T('Saltar al contenido', 'Skip to content')}</a>

<header class="nav">
  <div class="wrap">
    <a class="brand" href="#top" aria-label="Target">
      <svg viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="11.5" fill="none" stroke="#4f46e5" stroke-width="2.4"/><circle cx="13" cy="13" r="6.2" fill="none" stroke="#4f46e5" stroke-width="2.4"/><circle cx="13" cy="13" r="2.2" fill="#4f46e5"/></svg>
      Target
    </a>
    <nav aria-label="${T('Secciones', 'Sections')}">
      <a href="#pasos">Workflows</a>
      <a href="#targets">Targets</a>
      <a href="#agentes">${T('Agentes', 'Agents')}</a>
      <a href="#revision">${T('Revisión', 'PR review')}</a>
      <a href="#recovery">Recovery</a>
      <a href="#autonomia">${T('Autonomía', 'Autonomy')}</a>
      <a href="#coste">${T('Coste', 'Cost')}</a>
      <a href="#mcp">MCP</a>
      <a href="#servidor">target-server</a>
      <a href="#opensource">Open source</a>
    </nav>
    <div class="nav-end">
      <div class="lang" role="group" aria-label="Idioma / Language">
        ${langLink('es', 'ES')}
        ${langLink('en', 'EN')}
      </div>
      <a class="login" href="/login">${T('Entrar', 'Log in')}</a>
      <a class="btn small" href="#empezar">${T('Empezar', 'Get started')}</a>
    </div>
  </div>
</header>

<main id="top">

<section class="hero">
  <div class="wrap hero-grid">
    <p class="eyebrow">Workflow Driven Development · Open source</p>
    <h1>${T('Tu próxima funcionalidad es un <em>workflow</em>, no un prompt.', 'Your next feature is a <em>workflow</em>, not a prompt.')}</h1>
    <p class="lede">${T(
      '<strong>Target</strong> es un hub local que pone a trabajar a tus agentes de código paso a paso: cada paso tiene criterios de aceptación, reintentos y un plan de recuperación. <strong>target-server</strong> reúne en un panel lo que hacen todos los hubs de tu equipo, cuánto cuesta y quién puede hacer qué.',
      '<strong>Target</strong> is a local hub that puts your coding agents to work step by step: every step has acceptance criteria, retries and a recovery plan. <strong>target-server</strong> brings what every hub in your team does into one dashboard, with what it costs and who can do what.'
    )}</p>

    <div class="doors">
      <a class="door" href="#pasos" style="--k:var(--k-agent)">
        <b>${T('Programo con agentes', 'I code with agents')}</b>
        <span>${T('Workflows de pasos verificados, Targets con su planner, revisión de PR y recovery, en tu máquina.', 'Workflows of verified steps, Targets with a planner, PR review and recovery, on your machine.')}</span>
        <i>${T('Ver el hub', 'See the hub')} ↓</i>
      </a>
      <a class="door" href="#servidor" style="--k:var(--night)">
        <b>${T('Dirijo un equipo', 'I lead a team')}</b>
        <span>${T('Qué hacen los agentes, cuánto cuestan y quién puede hacer qué, en un panel.', 'What the agents do, what they cost and who can do what, in one dashboard.')}</span>
        <i>${T('Ver target-server', 'See target-server')} ↓</i>
      </a>
    </div>

    <div class="cta">
      <a class="btn" href="#empezar">${T('Usarlo en local', 'Run it locally')}</a>
      <a class="btn ghost" href="${REPO_URL}" target="_blank" rel="noopener">${T('Ver en GitHub', 'View on GitHub')}</a>
      <span class="hero-note">${T('Hub y servidor corren en tu máquina, sin pedir acceso · Linux, macOS y Windows · Node 24', 'Hub and server run on your machine, no access request · Linux, macOS and Windows · Node 24')}</span>
    </div>

    <div class="run">
      <div class="run-head">
        <b>${T('Un workflow real, repetido aquí paso a paso', 'A real workflow, replayed here step by step')}</b>
        <span>${T('33 pasos · 19 pipelines · 1 revisión standalone · 2 recuperaciones', '33 steps · 19 pipelines · 1 standalone review · 2 recoveries')}</span>
      </div>
      <ol class="track" id="track">
        ${node('ctx', 'ctx', T('Contexto', 'Context'), T('lo hereda cada paso', 'every step inherits it'))}
        ${node('command', '02', 'git-checkout-base', T('command · pipeline', 'command · pipeline'))}
        ${node('command', '03', 'npm-install', T('command · pipeline', 'command · pipeline'))}
        ${node('agent', '05–09', T('Desarrollo, con juez', 'Development, judged'), 'agent · claude-haiku-5-5')}
        ${node('command', '12', 'npm-test', T('command · pipeline', 'command · pipeline'))}
        ${node('command', '13', 'git-pr', T('command · pipeline', 'command · pipeline'))}
        ${node('standalone', '14', 'R1 Code review', 'standalone · Codex gpt-6.3-astra')}
        ${node('agent', '15', T('R2 Corregir hallazgos', 'R2 Fix the findings'), 'agent · claude-haiku-5-5')}
        ${node('agent', '24', T('QA en navegador', 'Browser QA'), T('agent · recovery con Opus', 'agent · recovery by Opus'))}
        ${node('command', '30', 'git-merge', T('command · pipeline', 'command · pipeline'))}
      </ol>
      <p class="run-say" id="run-say">${T('33/33 pasos · workflow completado', '33/33 steps · workflow completed')}</p>
      <div class="legend">
        <span><i style="--c:var(--k-agent)"></i>${T('Agent: el agente del workflow', 'Agent: the workflow’s agent')}</span>
        <span><i style="--c:var(--k-command)"></i>${T('Command: un pipeline, sin agente', 'Command: a pipeline, no agent')}</span>
        <span><i style="--c:var(--k-standalone)"></i>${T('Standalone: otra sesión, otro agente', 'Standalone: another session, another agent')}</span>
        <span><i style="--c:var(--s-recovery)"></i>Failure recovery</span>
      </div>
    </div>
  </div>

  <div class="wrap proof">
    <div class="nums">
      <div><b>705</b><span>${T('workflows reportados', 'workflows reported')}</span></div>
      <div><b>${T('142.162', '142,162')}</b><span>${T('eventos de agentes', 'agent events')}</span></div>
      <div><b>41 / 53</b><span>${T('milestones cerrados en 7 Targets', 'milestones done across 7 Targets')}</span></div>
      <div><b>25</b><span>${T('instancias de Target', 'Target instances')}</span></div>
      <div><b>5</b><span>${T('agentes de código distintos', 'different coding agents')}</span></div>
    </div>
    <p class="source">${T('Cifras del panel de una instalación real de target-server, 28 de diciembre de 2026.', 'Figures from the dashboard of a real target-server installation, 28 December 2026.')}</p>
  </div>
</section>

<section class="band" style="padding-top:56px">
  <div class="wrap">
    ${shot('all-workflows.webp', [116, 82, 1198, 780],
      ogImageAlt,
      T(
        '<b>El hub, en tu máquina.</b> Todos los workflows agrupados por Target, milestone y orden. Arriba, el planner en marcha; debajo, los tres workflows del milestone 2 ya completados.',
        '<b>The hub, on your machine.</b> Every workflow grouped by Target, milestone and order. On top, the planner at work; below, the three workflows of milestone 2, completed.'
      ),
      { eager: true })}
  </div>
</section>

<section id="pasos">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Workflows y pasos', 'Workflows and steps')}</p>
      <h2>${T('Un plan que puedes leer antes de que se ejecute', 'A plan you can read before it runs')}</h2>
      <p class="lede">${T(
        'Un workflow es una lista ordenada de pasos. Cada workflow tiene su propio agente y los pasos corren uno tras otro en la misma sesión, como una sola conversación que avanza. El siguiente paso no arranca hasta que el anterior termina y pasa su revisión.',
        'A workflow is an ordered list of steps. Each workflow has its own agent, and the steps run one after another in the same session, like one conversation that moves forward. The next step does not start until the previous one finishes and passes its review.'
      )}</p>
    </div>

    <div class="kinds">
      <div class="kind" style="--k:var(--k-agent)">
        <span class="tag">AGENT</span>
        <h3>${T('El agente hace la tarea', 'The agent does the task')}</h3>
        <p>${T(
          'Escribe la tarea y, si quieres, sus <span class="ui">Acceptance criteria</span>. Con criterios, el resultado se evalúa contra los archivos reales antes de avanzar; un rechazo repite el paso con el motivo, hasta agotar los reintentos.',
          'Write the task and, if you want, its <span class="ui">Acceptance criteria</span>. With criteria, the result is checked against the real files before moving on; a rejection repeats the step with the reason, until the retries run out.'
        )}</p>
      </div>
      <div class="kind" style="--k:var(--k-command)">
        <span class="tag">COMMAND</span>
        <h3>${T('El hub ejecuta un pipeline', 'The hub runs a pipeline')}</h3>
        <p>${T(
          'Checkout, install, lint, test, build, PR, merge. Sin agente, sin sesión y sin gastar tokens. Si falla, un <span class="ui">Agent on failure</span> opcional arregla la causa y el pipeline se repite.',
          'Checkout, install, lint, test, build, PR, merge. No agent, no session and no tokens spent. If it fails, an optional <span class="ui">Agent on failure</span> fixes the cause and the pipeline runs again.'
        )}</p>
      </div>
      <div class="kind" style="--k:var(--k-standalone)">
        <span class="tag">STANDALONE</span>
        <h3>${T('Una sesión aparte', 'A session of its own')}</h3>
        <p>${T(
          'Corre fuera de la conversación principal, con el agente, modelo, effort, permisos y sandbox que elijas para ese paso. No ve el chat; su respuesta se entrega al siguiente paso.',
          'It runs outside the main conversation, with the agent, model, effort, permissions and sandbox you choose for that step. It does not see the chat; its answer is handed to the next step.'
        )}</p>
      </div>
    </div>

    <div class="stack">
      ${shot('canvas.webp', [136, 58, 1158, 614],
        T(
          'Canvas de un workflow: un paso de pipeline con su agente on failure, un paso standalone con juez y un paso de agente',
          'A workflow canvas: a pipeline step with its on-failure agent, a standalone step with a judge and an agent step'
        ),
        T(
          '<b>Canvas del workflow.</b> El paso 13 es un pipeline con su agente para cuando falla; el 14, una revisión standalone; el círculo es el juez de cada paso con criterios.',
          '<b>The workflow canvas.</b> Step 13 is a pipeline with its agent for when it fails; step 14, a standalone review; the circle is the judge of each step that has criteria.'
        ))}

      <div class="split">
        <ul class="controls">
          <li><b>Max retries · Interval (s)</b>${T('Cuántas veces se repite un paso rechazado y cada cuánto.', 'How many times a rejected step repeats, and how often.')}</li>
          <li><b>Manual review</b>${T('El workflow queda en waiting hasta que pulsas Continue.', 'The workflow stays in waiting until you press Continue.')}</li>
          <li><b>Use subagent</b>${T('El paso se delega y la sesión principal solo guarda el resumen.', 'The step is delegated and the main session keeps only the summary.')}</li>
          <li><b>Recover on failure</b>${T('Si el paso falla del todo, un agente corrige el plan.', 'If the step fails for good, an agent fixes the plan.')}</li>
          <li><b>Notes</b>${T('Una línea de tiempo por paso, con notas del agente y tuyas.', 'A timeline per step, with the agent’s notes and yours.')}</li>
          <li><b>Schedule</b>${T('Una vez, a diario o cada semana, con zona horaria.', 'Once, daily or weekly, with a time zone.')}</li>
          <li><b>Clone · Start from template</b>${T('Un workflow nuevo a partir de otro o de una plantilla.', 'A new workflow from another one or from a template.')}</li>
          <li><b>${T('10 min sin progreso', '10 min without progress')}</b>${T('Un paso falla por quedarse callado, no por tardar.', 'A step fails for going silent, not for taking long.')}</li>
        </ul>
        ${shot('step-command.webp', [136, 70, 1158, 800],
          T(
            'Formulario de un paso de tipo Command con pipeline, Agent on success, Agent on failure, Manual review y Recover on failure',
            'The form of a Command step with pipeline, Agent on success, Agent on failure, Manual review and Recover on failure'
          ),
          T('<b>Añadir un paso.</b> Tres tipos en la misma ficha: Agent, Command y Standalone.', '<b>Adding a step.</b> Three kinds in the same form: Agent, Command and Standalone.'))}
      </div>
    </div>
  </div>
</section>

<section id="targets" class="band">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Targets, milestones y planner', 'Targets, milestones and planner')}</p>
      <h2>${T('Dale un objetivo, no una lista de tareas', 'Give it a goal, not a task list')}</h2>
      <p class="lede">${T(
        'Un Target es un objetivo con un <span class="ui">Done when</span> verificable. Se divide en milestones; cada milestone agrupa uno o más workflows y se cierra cuando todos terminan.',
        'A Target is a goal with a verifiable <span class="ui">Done when</span>. It is split into milestones; each milestone groups one or more workflows and is done when all of them complete.'
      )}</p>
    </div>
    <div class="split">
      <div class="stack">
        <div class="prose">
          <p>${T(
            '<strong>El planner es un workflow más</strong>, con su agente, su modelo y su effort. El hub lo despierta cuando un milestone termina, cuando falla o cuando le envías una nota. Entre despertares no hay ningún proceso suyo corriendo.',
            '<strong>The planner is one more workflow</strong>, with its own agent, model and effort. The hub wakes it when a milestone ends, when one fails or when you send it a note. Between wakes, no planner process is running.'
          )}</p>
          <p>${T(
            'Planifica en detalle solo el siguiente milestone: crea y lanza sus workflows, reordena o salta los posteriores, registra el release y deja una nota con su decisión. <strong>Nunca escribe código.</strong>',
            'It plans only the next milestone in detail: it creates and starts its workflows, reorders or skips later ones, records the release and leaves a note with its decision. <strong>It never writes code.</strong>'
          )}</p>
          <p>${T(
            'Con <code>/target</code> en tu agente, una entrevista de una pregunta cada vez deja creado el objetivo, sus criterios, los directorios de trabajo, el planner y los tags de release.',
            'With <code>/target</code> in your agent, an interview of one question at a time creates the goal, its criteria, the working directories, the planner and the release tags.'
          )}</p>
        </div>
        <div class="card">
          <p class="card-title">${T('Un Target real, a mitad de camino', 'A real Target, halfway there')}</p>
          <ol class="rail">
            <li style="--c:var(--s-done)"><b>M1 · Registers and shifts</b><span>${T('done · v0.1.0 · 3 de 3 workflows · 3 PR', 'done · v0.1.0 · 3 of 3 workflows · 3 PRs')}</span></li>
            <li style="--c:var(--s-done)"><b>M2 · Cash in</b><span>${T('done · v0.2.0 · 3 de 3 workflows · 3 PR', 'done · v0.2.0 · 3 of 3 workflows · 3 PRs')}</span></li>
            <li style="--c:var(--s-running)"><b>M3 · Withdrawals and control</b><span>${T('running · 4 workflows creados por el planner', 'running · 4 workflows created by the planner')}</span></li>
            <li><b>M4</b><span>${T('planned · por ahora, solo un título', 'planned · only a title for now')}</span></li>
            <li><b>M5</b><span>${T('planned · por ahora, solo un título', 'planned · only a title for now')}</span></li>
          </ol>
        </div>
      </div>
      <div class="stack">
        ${shot('target.webp', [472, 82, 842, 560],
          T(
            'Página de un Target con sus botones Pause Target, Pause planner, Add milestone y Edit goal, el planner en ejecución con claude-opus-5-6 y effort xhigh, y los criterios Done when',
            'A Target page with its Pause Target, Pause planner, Add milestone and Edit goal buttons, the planner running on claude-opus-5-6 with xhigh effort, and the Done when criteria'
          ),
          T(
            '<b>La página del Target.</b> Pause Target, Pause planner, Add milestone y Edit goal; el planner corre con claude-opus-5-6 y effort xhigh.',
            '<b>The Target page.</b> Pause Target, Pause planner, Add milestone and Edit goal; the planner runs on claude-opus-5-6 with xhigh effort.'
          ))}
        ${shot('target-timeline.webp', [472, 58, 842, 640],
          T(
            'Releases de un Target con sus pull requests y la línea de tiempo del planner con entradas wake, decision y release',
            'A Target’s releases with their pull requests, and the planner timeline with wake, decision and release entries'
          ),
          T(
            '<b>Releases y registro del planner.</b> Cada milestone deja su versión y sus PR; cada despertar deja escrito qué decidió y por qué.',
            '<b>Releases and the planner log.</b> Each milestone leaves its version and its PRs; each wake leaves in writing what it decided and why.'
          ))}
      </div>
    </div>
  </div>
</section>

<section id="agentes">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Agentes, modelos y effort', 'Agents, models and effort')}</p>
      <h2>${T('Cada trabajo, con el agente que le conviene', 'Each job, with the agent that suits it')}</h2>
      <p class="lede">${T(
        'Target trabaja con cinco agentes: Claude Code, Cursor Agent, OpenAI Codex, GitHub Copilot CLI y free-code. El agente se elige al crear el workflow. El modelo y el effort se fijan en tres sitios: el workflow, Failure recovery y cada paso standalone.',
        'Target works with five agents: Claude Code, Cursor Agent, OpenAI Codex, GitHub Copilot CLI and free-code. You choose the agent when you create the workflow. Model and effort are set in three places: the workflow, Failure recovery and each standalone step.'
      )}</p>
    </div>

    <div class="stack">
      <div>
        <p class="card-title">${T('El reparto del workflow de ejemplo', 'The cast of the example workflow')}</p>
        <div class="cast">
          <div style="--k:var(--k-agent)"><small>${T('Construye', 'Builds')}</small><b>Claude Code</b><span>claude-haiku-5-5 · xhigh</span></div>
          <div style="--k:var(--k-standalone)"><small>${T('Revisa el PR', 'Reviews the PR')}</small><b>OpenAI Codex</b><span>gpt-6.3-astra · high</span></div>
          <div style="--k:var(--s-recovery)"><small>${T('Recupera el plan', 'Recovers the plan')}</small><b>Claude Code</b><span>claude-opus-5-6 · xhigh</span></div>
          <div style="--k:var(--accent-ink)"><small>${T('Planifica el Target', 'Plans the Target')}</small><b>Claude Code</b><span>claude-opus-5-6 · xhigh</span></div>
        </div>
      </div>

      <div class="split flip">
        <div class="stack">
          <div class="tablewrap">
            <table>
              <thead><tr><th>${T('Agente', 'Agent')}</th><th>${T('Niveles de effort', 'Effort levels')}</th></tr></thead>
              <tbody>
                <tr><td>Claude Code</td><td><span class="lv">low · medium · high · xhigh · max</span></td></tr>
                <tr><td>OpenAI Codex</td><td><span class="lv">low · medium · high · xhigh · max</span></td></tr>
                <tr><td>GitHub Copilot CLI</td><td><span class="lv">none · minimal · low · medium · high · xhigh · max</span></td></tr>
                <tr><td>Cursor Agent, free-code</td><td>${T('El effort va dentro del id del modelo.', 'The effort is part of the model id.')}</td></tr>
              </tbody>
            </table>
          </div>
          <div class="prose">
            <p>${T(
              '<strong>Sandbox.</strong> En esta máquina o en un contenedor Docker con su propia imagen, montajes opcionales y límites de 4 GB de memoria, 2 CPU y 512 procesos.',
              '<strong>Sandbox.</strong> This machine, or a Docker container with its own image, optional mounts and limits of 4 GB of memory, 2 CPUs and 512 processes.'
            )}</p>
            <p>${T(
              '<strong>Agent permissions.</strong> Read-only por defecto, y de ahí acceptEdits, auto, dontAsk, plan y bypassPermissions, que pide una confirmación explícita.',
              '<strong>Agent permissions.</strong> Read-only by default, then acceptEdits, auto, dontAsk, plan and bypassPermissions, which asks for an explicit confirmation.'
            )}</p>
            <p>${T('El modelo y el effort se pueden cambiar después, entre un paso y el siguiente.', 'Model and effort can be changed later, between one step and the next.')}</p>
          </div>
          ${shot('models.webp', [116, 56, 810, 462],
            T(
              'Ajustes de un workflow: modelo claude-haiku-5-5 con effort xhigh, y Recovery model claude-opus-5-6 con Recovery effort xhigh',
              'A workflow’s settings: model claude-haiku-5-5 with xhigh effort, and Recovery model claude-opus-5-6 with xhigh Recovery effort'
            ),
            T('<b>Dos modelos en un mismo workflow.</b> Haiku para el trabajo, Opus para la recuperación.', '<b>Two models in one workflow.</b> Haiku for the work, Opus for the recovery.'))}
        </div>
        ${shot('new-workflow.webp', [448, 16, 544, 868],
          T(
            'Formulario New workflow con Working directory, Agent runtime, Model, Effort y Run on a conversation',
            'The New workflow form with Working directory, Agent runtime, Model, Effort and Run on a conversation'
          ),
          T(
            '<b>New workflow.</b> Directorio, agente, modelo, effort, y más abajo sandbox, permisos, plantilla y Target.',
            '<b>New workflow.</b> Directory, agent, model, effort, and further down sandbox, permissions, template and Target.'
          ))}
      </div>
    </div>
  </div>
</section>

<section id="revision" class="band">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Pasos standalone', 'Standalone steps')}</p>
      <h2>${T('Una revisión de PR que no vio cómo se escribió el código', 'A PR review that never saw how the code was written')}</h2>
      <p class="lede">${T(
        'El revisor entra en una sesión nueva, sin la conversación que produjo el cambio y, si quieres, con otro agente y otro modelo. En el ejemplo, el trabajo de Claude Haiku lo revisa OpenAI Codex.',
        'The reviewer starts in a new session, without the conversation that produced the change and, if you want, with another agent and another model. In the example, OpenAI Codex reviews the work of Claude Haiku.'
      )}</p>
    </div>
    <div class="split even">
      <ol class="seq">
        <li style="--k:var(--k-command)"><span>${T('<b>git-pr</b> abre el pull request y espera a CI. Es un pipeline.', '<b>git-pr</b> opens the pull request and waits for CI. It is a pipeline.')}</span></li>
        <li style="--k:var(--k-standalone)"><span>${T('<b>R1 Code review</b> lee el diff real y publica cada hallazgo como comentario en el PR. Nunca corrige.', '<b>R1 Code review</b> reads the real diff and posts each finding as a comment on the PR. It never fixes.')}</span></li>
        <li style="--k:var(--k-agent)"><span>${T('<b>R2</b>: el agente del workflow corrige, hace push y responde a cada comentario.', '<b>R2</b>: the workflow’s agent fixes, pushes and replies to each comment.')}</span></li>
        <li style="--k:var(--k-command)"><span>${T('<b>lint, install, test y build</b> otra vez, como pipelines.', '<b>lint, install, test and build</b> again, as pipelines.')}</span></li>
        <li style="--k:var(--k-agent)"><span>${T('<b>QA en navegador</b> con informe, y después el merge.', '<b>Browser QA</b> with a report, and then the merge.')}</span></li>
      </ol>
      <div class="stack">
        <div class="card">
          <p class="card-title">${T('Resultado en el workflow de ejemplo', 'Result in the example workflow')}</p>
          <p class="result">${T('7 comentarios publicados, 7 corregidos, 0 descartados.', '7 comments posted, 7 fixed, 0 dismissed.')}</p>
        </div>
        <p class="aside">${T(
          'Un paso standalone sirve también para dar a una sola parte un modelo más barato o más capaz, o menos permisos que al resto.',
          'A standalone step is also the way to give one part a cheaper or stronger model, or fewer permissions than the rest.'
        )}</p>
      </div>
    </div>
    <div style="margin-top:32px">
      ${shot('review.webp', [136, 388, 1158, 454],
        T(
          'Paso standalone de revisión: agente OpenAI Codex, modelo gpt-6.3-astra, effort high, criterios de aceptación y la nota con los siete hallazgos',
          'The standalone review step: agent OpenAI Codex, model gpt-6.3-astra, effort high, acceptance criteria and the note with the seven findings'
        ),
        T(
          '<b>El paso R1, tal como quedó.</b> Agente, modelo y effort propios; permisos y sandbox heredados; la nota lista los siete hallazgos publicados en el PR.',
          '<b>Step R1, as it ended.</b> Its own agent, model and effort; inherited permissions and sandbox; the note lists the seven findings posted on the PR.'
        ))}
    </div>
  </div>
</section>

<section id="recovery">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">Failure recovery</p>
      <h2>${T('Cuando un paso falla del todo, se arregla el plan', 'When a step fails for good, the plan gets fixed')}</h2>
      <p class="lede">${T(
        'Con <span class="ui">Recover on failure</span>, cuando a un paso no le quedan reintentos, un agente de recuperación abre una sesión nueva, lee por qué falló y corrige el plan. Reescribe el paso fallido y los pendientes; puede añadir, borrar o mover pasos. Nunca toca el código.',
        'With <span class="ui">Recover on failure</span>, when a step has no retries left, a recovery agent opens a new session, reads why it failed and fixes the plan. It rewrites the failed step and the pending ones; it can add, delete or move steps. It never touches the code.'
      )}</p>
    </div>
    <div class="split even">
      <blockquote>
        ${T(
          '«Qué lo bloqueaba: el criterio pedía revisar los casos ciegos sin decir cuáles son, y cada evaluación encontraba otros. Qué se cambió: lista cerrada de casos ciegos con su usuario y sus capturas. No se quitó ni se aflojó ningún caso. El operador no tiene que hacer nada.»',
          '“What blocked it: the criterion asked to check the blind cases without saying which ones, and each evaluation found different ones. What changed: a closed list of blind cases with their user and their captures. No case was dropped or weakened. The operator has nothing to do.”'
        )}
        <footer>${T('Nota de recovery del paso de QA, resumida', 'Recovery note of the QA step, shortened and translated')}</footer>
      </blockquote>
      <div class="prose">
        <p>${T(
          'Después <strong>relanza el workflow en su misma conversación</strong>, o se rinde y te avisa. El modelo y el effort de recuperación se eligen aparte de los del workflow.',
          'Then it <strong>relaunches the workflow in its own conversation</strong>, or gives up and tells you. The recovery model and effort are chosen apart from the workflow’s.'
        )}</p>
        <p>${T(
          'No se dispara si abortas tú, si se alcanza un límite de uso o si un pipeline no está aprobado.',
          'It does not trigger if you abort, if a usage limit is reached or if a pipeline is not approved.'
        )}</p>
      </div>
    </div>
    <div style="margin-top:32px">
      ${shot('recovery.webp', [136, 205, 1158, 488],
        T(
          'Notas de Failure recovery en un paso: qué texto cambió, por qué, y el cambio de estado de failed a pending',
          'Failure recovery notes on a step: which text changed, why, and the status change from failed to pending'
        ),
        T(
          '<b>Cada cambio deja nota.</b> Qué decía el paso, qué dice ahora, el motivo y el estado que vuelve de failed a pending.',
          '<b>Every change leaves a note.</b> What the step said, what it says now, the reason, and the status going back from failed to pending.'
        ))}
    </div>
  </div>
</section>

<section id="autonomia" class="band">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Memory y autonomía', 'Memory and autonomy')}</p>
      <h2>${T('Autónomo hasta donde tú digas', 'Autonomous as far as you say')}</h2>
      <p class="lede">${T(
        'La memoria es un archivo con tus reglas permanentes. Los agentes y las skills la leen antes de decidir algo que un paso no detalla: qué modelo usar, qué pipeline cubre cada rol, qué no se toca nunca. Dónde se detiene una ejecución para esperarte lo marcas tú, con estos controles.',
        'The memory is a file with your standing rules. Agents and skills read it before deciding anything a step does not spell out: which model to use, which pipeline covers each role, what is never touched. Where a run stops to wait for you is yours to set, with these controls.'
      )}</p>
    </div>

    <div class="dial">
      <div class="dial-ends"><span>${T('Espera tu autorización', 'Waits for your approval')}</span><span>${T('Trabaja solo', 'Works on its own')}</span></div>
      <div class="dial-bar" aria-hidden="true"></div>
      <ol>
        <li style="--c:#f97316"><b>Agent permissions: Read-only</b>${T('El valor por defecto. El agente responde, pero no escribe archivos ni ejecuta comandos.', 'The default. The agent answers, but writes no files and runs no commands.')}</li>
        <li style="--c:#f59e0b"><b>${T('Manual review en un paso', 'Manual review on a step')}</b>${T('El workflow queda en waiting. Tú pulsas Continue, abortas o añades un paso de corrección.', 'The workflow stays in waiting. You press Continue, abort, or add a correction step.')}</li>
        <li style="--c:#eab308"><b>«Merge only after my approval»</b>${T('Escrito en las instrucciones del Target, añade una puerta de revisión antes de cada merge.', 'Written in the Target’s instructions, it adds a review gate before each merge.')}</li>
        <li style="--c:#6366f1"><b>Pause Target · Pause planner</b>${T('Nada nuevo arranca; lo que está en marcha termina. Reanudas cuando quieras.', 'Nothing new starts; what is running finishes. You resume whenever you want.')}</li>
        <li style="--c:#34a29b"><b>${T('Un sí permanente en Hard rules', 'A standing yes in Hard rules')}</b>${T('Una línea en la memoria autoriza a los planners a usar bypassPermissions. Sin ella, nunca lo hacen.', 'One line in the memory lets planners use bypassPermissions. Without it, they never do.')}</li>
        <li style="--c:#10b981"><b>${T('Target con planner', 'Target with a planner')}</b>${T('Crea, lanza, replanifica y registra el release de cada milestone sin preguntar.', 'It creates, starts, replans and records the release of each milestone without asking.')}</li>
      </ol>
    </div>

    <div class="three" style="margin-top:32px">
      <p>${T(
        '<strong>Seis secciones fijas</strong>: Hard rules, Agent settings, Roles → templates and pipelines, When a pipeline or template is missing, Lessons y Projects.',
        '<strong>Six fixed sections</strong>: Hard rules, Agent settings, Roles → templates and pipelines, When a pipeline or template is missing, Lessons and Projects.'
      )}</p>
      <p>${T(
        '<strong>La editas tú</strong>, o las skills después de tu sí a la línea exacta. Guarda un historial de 100 versiones que puedes restaurar.',
        '<strong>You edit it</strong>, or the skills do after your yes to the exact line. It keeps a history of 100 versions that you can restore.'
      )}</p>
      <p>${T(
        '<strong>Slack te avisa</strong> cuando un paso espera tu revisión, cuando un workflow termina y cuando recovery relanza o se rinde.',
        '<strong>Slack tells you</strong> when a step waits for your review, when a workflow finishes and when recovery relaunches or gives up.'
      )}</p>
    </div>
    <div style="margin-top:28px">
      ${shot('memory.webp', [116, 96, 1200, 640],
        T(
          'Memoria del hub con sus Hard rules y el historial de cambios aprobados por el operador',
          'The hub’s memory with its Hard rules and the history of changes approved by the operator'
        ),
        T(
          '<b>Memory.</b> A la izquierda, las Hard rules con su fecha y su motivo. A la derecha, el historial: el día en que el operador dio a los planners el sí permanente.',
          '<b>Memory.</b> On the left, the Hard rules with their date and reason. On the right, the history: the day the operator gave planners the standing yes.'
        ))}
    </div>
  </div>
</section>

<section id="coste">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Pipelines, templates y cuota', 'Pipelines, templates and quota')}</p>
      <h2>${T('Los tokens, para lo que necesita pensar', 'Tokens, for the work that needs thinking')}</h2>
    </div>
    <div class="bigstat">
      <b>19<small> ${T('de', 'of')} 33</small></b>
      <p>${T(
        'pasos del workflow de ejemplo fueron pipelines. Los ejecutó el hub: sin agente, sin sesión y sin tokens.',
        'steps of the example workflow were pipelines. The hub ran them: no agent, no session, no tokens.'
      )}</p>
    </div>

    <div class="four">
      <div class="card">
        <h3>Pipelines</h3>
        <p>${T(
          'YAML al estilo de GitHub Actions, con inputs, env, secrets y timeouts. El paso siguiente recibe solo un resumen y las últimas líneas del log. Un agente puede redactar un pipeline; solo una persona lo aprueba.',
          'YAML in the style of GitHub Actions, with inputs, env, secrets and timeouts. The next step receives only a summary and the last lines of the log. An agent can draft a pipeline; only a person approves it.'
        )}</p>
        ${shot('pipeline.webp', [116, 82, 1198, 700],
          T(
            'Catálogo de pipelines con git-pr abierto: YAML con inputs, env, timeout y la marca Trusted',
            'The pipeline catalog with git-pr open: YAML with inputs, env, timeout and the Trusted mark'
          ),
          T('29 pipelines en el catálogo: git, npm, python y servidores de QA.', '29 pipelines in the catalog: git, npm, python and QA servers.'))}
      </div>
      <div class="card">
        <h3>Templates</h3>
        <p>${T(
          'Listas de pasos con nombre y tags: checkout, lint, install, test, build, QA, PR y merge. Empiezas un workflow desde una o la añades a uno que ya existe. Se exportan e importan como JSON, con sus pipelines dentro.',
          'Named, tagged lists of steps: checkout, lint, install, test, build, QA, PR and merge. You start a workflow from one or append it to an existing one. They export and import as JSON, with their pipelines inside.'
        )}</p>
        ${shot('template.webp', [472, 82, 842, 592],
          T(
            'Editor de una plantilla de 13 pasos cuyo primer paso es un Command step con el pipeline git-checkout-base',
            'The editor of a 13-step template whose first step is a Command step with the git-checkout-base pipeline'
          ),
          T('Una plantilla de 13 pasos para un módulo de servidor.', 'A 13-step template for a server module.'))}
      </div>
      <div class="card">
        <h3>Usage protection</h3>
        <p>${T(
          'Antes de lanzar un agente, el hub lee el uso de tu cuenta de Claude, Codex o Copilot. Por encima del 90 % el lanzamiento espera en <span class="ui">Quota wait</span> y se reanuda solo cuando la ventana baja. El umbral se ajusta por agente.',
          'Before launching an agent, the hub reads the usage of your Claude, Codex or Copilot account. Above 90% the launch waits in <span class="ui">Quota wait</span> and resumes by itself once the window is back under it. The threshold is adjustable per agent.'
        )}</p>
        ${shot('quota.webp', [116, 56, 640, 420],
          T(
            'Ajustes de Quota: protección activada, umbral por defecto 90 y valores por agente para Claude, Codex y GitHub Copilot',
            'Quota settings: protection enabled, default threshold 90 and per-agent values for Claude, Codex and GitHub Copilot'
          ),
          T('Settings → Quota.', 'Settings → Quota.'))}
      </div>
      <div class="card">
        <h3>${T('Contexto a la vista', 'Context in sight')}</h3>
        <p>${T(
          'Cada conversación muestra su contexto, sus turnos y sus tokens. <span class="ui">Use subagent</span> mantiene ligera la sesión principal, un paso standalone puede usar un modelo más barato, y Start ejecuta solo los pasos marcados.',
          'Every conversation shows its context, turns and tokens. <span class="ui">Use subagent</span> keeps the main session light, a standalone step can use a cheaper model, and Start runs only the ticked steps.'
        )}</p>
        ${shot('context.webp', [136, 577, 1158, 280],
          T(
            'Panel Conversation con el medidor de contexto: 129.9k de 200k, 1233 turnos',
            'The Conversation panel with the context meter: 129.9k of 200k, 1233 turns'
          ),
          T('Context 129.9k / 200.0k tras 33 pasos.', 'Context 129.9k / 200.0k after 33 steps.'))}
      </div>
    </div>
  </div>
</section>

<section id="mcp" class="band">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('MCP y skills', 'MCP and skills')}</p>
      <h2>${T('Todo el hub, desde la conversación con tu agente', 'The whole hub, from the conversation with your agent')}</h2>
      <p class="lede">${T(
        'El instalador hace dos cosas más: registra el servidor MCP <code>target</code> en cada agente que tengas instalado y copia cuatro skills a su carpeta. Desde entonces creas, lanzas y revisas workflows sin salir de la conversación.',
        'The installer does two more things: it registers the <code>target</code> MCP server in every agent you have installed and copies four skills into its folder. From then on you create, start and review workflows without leaving the conversation.'
      )}</p>
    </div>

    <div class="split even">
      <div class="card">
        <p class="card-title">${T('Qué se instala y dónde', 'What gets installed, and where')}</p>
        <div class="tablewrap">
          <table class="paths">
            <thead><tr><th>${T('Agente', 'Agent')}</th><th>${T('Servidor MCP', 'MCP server')}</th><th>Skills</th></tr></thead>
            <tbody>
              <tr><td>Claude Code</td><td><span class="lv">~/.claude.json</span></td><td><span class="lv">~/.claude/skills</span></td></tr>
              <tr><td>Cursor Agent</td><td><span class="lv">~/.cursor/mcp.json</span></td><td><span class="lv">~/.cursor/skills</span></td></tr>
              <tr><td>OpenAI Codex</td><td><span class="lv">~/.codex/config.toml</span></td><td><span class="lv">~/.agents/skills</span></td></tr>
              <tr><td>GitHub Copilot CLI</td><td><span class="lv">~/.copilot/mcp-config.json</span></td><td><span class="lv">~/.copilot/skills</span></td></tr>
              <tr><td>free-code</td><td><span class="lv">~/.free-code/agent/mcp.json</span></td><td><span class="lv">~/.free-code/skills</span></td></tr>
              <tr><td>Claude Desktop</td><td>${T('opcional, si ya tiene configuración', 'optional, if it already has a config')}</td><td>—</td></tr>
            </tbody>
          </table>
        </div>
        <p class="aside" style="margin-top:14px">${T(
          'Solo se toca el agente que está instalado. Si instalas otro después, repite la copia con estos dos comandos:',
          'Only installed agents are touched. If you install another one later, repeat the copy with these two commands:'
        )}</p>
<pre style="margin-top:12px">node hub/cli.ts sync-mcp
node hub/cli.ts sync-skills</pre>
      </div>

      <div class="card">
        <p class="card-title">${T('El servidor MCP', 'The MCP server')}</p>
        <p class="result">${T('105 herramientas sobre el hub que corre en tu máquina.', '105 tools over the hub running on your machine.')}</p>
        <ul class="groups">
          <li><b>Workflows</b><span><code>create_workflow</code> <code>start_workflow</code> <code>pause_workflow</code> <code>clone_workflow</code></span></li>
          <li><b>${T('Pasos y notas', 'Steps and notes')}</b><span><code>add_step</code> <code>edit_step</code> <code>continue_step</code> <code>add_step_note</code></span></li>
          <li><b>Targets</b><span><code>create_target</code> <code>add_milestone</code> <code>add_target_note</code> <code>record_target_release</code></span></li>
          <li><b>${T('Catálogo', 'Catalog')}</b><span><code>create_pipeline</code> <code>create_template</code> <code>add_steps_from_template</code></span></li>
          <li><b>${T('Programación', 'Schedules')}</b><span><code>set_schedule</code> <code>preview_schedule</code> <code>cancel_schedule</code></span></li>
          <li><b>${T('Memoria y ajustes', 'Memory and settings')}</b><span><code>read_memory</code> <code>update_memory</code> <code>get_model_settings</code></span></li>
        </ul>
        <p class="aside">${T(
          'Necesita el hub en marcha. Lee el token del hub de la configuración de Target al arrancar, así que no hay nada que pegar a mano.',
          'It needs the hub running. It reads the hub token from the Target config at startup, so there is nothing to paste by hand.'
        )}</p>
      </div>
    </div>

    <p class="card-title" style="margin:44px 0 16px">${T('Las cuatro skills, con un ejemplo de cada una', 'The four skills, with an example of each')}</p>
    <div class="skillgrid">
      <div class="skill">
        <code class="skill-name">/target</code>
        <h3>${T('Persigue un objetivo hasta el final', 'Pursue a goal to the end')}</h3>
        <p class="say"><small>${T('Tú escribes', 'You write')}</small>${T('/target quiero una app de caja instalable para el backoffice', '/target I want an installable cash register app for the backoffice')}</p>
        <p>${T(
          'Te entrevista con una pregunta cada vez: objetivo, criterios «Done when», directorios, agente, modelo y effort del planner, tags de release y primeros milestones. Crea el Target y arranca el planner.',
          'It interviews you one question at a time: goal, “Done when” criteria, directories, the planner’s agent, model and effort, release tags and first milestones. It creates the Target and starts the planner.'
        )}</p>
        <ul class="modes">
          <li><code>/target status</code>${T('milestones, releases y últimas decisiones', 'milestones, releases and latest decisions')}</li>
          <li><code>/target note</code>${T('envía una nota que despierta al planner', 'sends a note that wakes the planner')}</li>
          <li><code>/target link</code>${T('une un workflow que ya existe a un milestone', 'links an existing workflow to a milestone')}</li>
          <li><code>/target pause</code> · <code>resume</code>${T('detiene y reanuda al planner', 'stops and resumes the planner')}</li>
        </ul>
      </div>
      <div class="skill">
        <code class="skill-name">create-workflow</code>
        <h3>${T('Un workflow bien planteado', 'One well-formed workflow')}</h3>
        <p class="say"><small>${T('Tú escribes', 'You write')}</small>${T('crea un workflow para exportar los pedidos a CSV', 'create a workflow to export orders to CSV')}</p>
        <p>${T(
          'Pregunta qué agente, modelo y effort, sandbox, directorio, permisos, Failure recovery y plantilla quieres. Después escribe el contexto y los pasos completos, cada uno con sus criterios de aceptación y al menos 2 reintentos.',
          'It asks which agent, model and effort, sandbox, directory, permissions, Failure recovery and template you want. Then it writes the context and the complete steps, each with its acceptance criteria and at least 2 retries.'
        )}</p>
      </div>
      <div class="skill">
        <code class="skill-name">build-workflow</code>
        <h3>${T('Un programa de varios módulos', 'A program of several modules')}</h3>
        <p class="say"><small>${T('Tú escribes', 'You write')}</small>${T('una épica con un workflow por módulo: server, core y backoffice', 'an epic with one workflow per module: server, core and backoffice')}</p>
        <p>${T(
          'Crea un workflow por módulo con la misma forma: checkout, install, desarrollo, lint, test, build, servidor, QA con informe HTML, PR y merge. Los encadena en orden, puede añadir la revisión de PR y, con ClickUp, crea la épica y sus tareas.',
          'It creates one workflow per module with the same shape: checkout, install, development, lint, test, build, serve, QA with an HTML report, PR and merge. It chains them in order, can add the PR review and, with ClickUp, creates the epic and its tasks.'
        )}</p>
      </div>
      <div class="skill">
        <code class="skill-name">target-workflows</code>
        <h3>${T('Los workflows que ya existen', 'The workflows that already exist')}</h3>
        <p class="say"><small>${T('Tú escribes', 'You write')}</small>${T('pausa el workflow de backoffice y añade un paso de lint antes del PR', 'pause the backoffice workflow and add a lint step before the PR')}</p>
        <p>${T(
          'Lista, edita y borra workflows, añade o cambia pasos, fija el contexto y controla la ejecución: arrancar, pausar, reanudar.',
          'It lists, edits and deletes workflows, adds or changes steps, sets the context and controls the run: start, pause, resume.'
        )}</p>
      </div>
    </div>

    <div class="three" style="margin-top:36px">
      <p>${T(
        '<strong>Los agentes usan las mismas herramientas.</strong> El planner crea y arranca los workflows de cada milestone y registra el release por MCP.',
        '<strong>The agents use the same tools.</strong> The planner creates and starts each milestone’s workflows and records the release through MCP.'
      )}</p>
      <p>${T(
        '<strong>Cada paso deja su nota.</strong> Enlaces de PR, hallazgos de la revisión y resultados de QA quedan en la línea de tiempo del paso.',
        '<strong>Every step leaves its note.</strong> PR links, review findings and QA results stay on the step’s timeline.'
      )}</p>
      <p>${T(
        '<strong>La memoria se lee por MCP.</strong> Las skills la consultan antes de su primera pregunta, y el agente de recuperación antes de tocar el plan.',
        '<strong>The memory is read through MCP.</strong> The skills check it before their first question, and the recovery agent before it touches the plan.'
      )}</p>
    </div>
  </div>
</section>

<section id="servidor" class="server">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">target-server</p>
      <h2>${T('Lo que hacen todos tus agentes, en un panel', 'What all your agents do, in one dashboard')}</h2>
      <p class="lede">${T(
        'El hub trabaja solo y en local. Cuando lo vinculas a <strong>target-server</strong>, cada workflow, paso, nota, recuperación y consumo de tokens llega a un panel común. Si el servidor se cae o revocas el vínculo, los workflows siguen. <strong>También lo corres tú</strong>: en tu máquina, en tu infraestructura, o usas el que ya está desplegado en targetworkflows.com.',
        'The hub works on its own, locally. When you link it to <strong>target-server</strong>, every workflow, step, note, recovery and token count reaches a shared dashboard. If the server goes down or you revoke the link, the workflows carry on. <strong>You can run it yourself too</strong>: on your machine, on your infrastructure, or use the one already deployed at targetworkflows.com.'
      )}</p>
    </div>

    <div class="nums">
      <div><b>4 s</b><span>${T('refresco de Activity', 'Activity refresh')}</span></div>
      <div><b>${T('34.816 M', '34,816M')}</b><span>${T('tokens de entrada medidos', 'input tokens measured')}</span></div>
      <div><b>${T('140,7 M', '140.7M')}</b><span>${T('tokens de salida medidos', 'output tokens measured')}</span></div>
      <div><b>${T('$2.586', '$2,586')}</b><span>${T('coste estimado de 705 workflows', 'estimated cost of 705 workflows')}</span></div>
      <div><b>${T('$1.107', '$1,107')}</b><span>${T('coste estimado de 7 Targets', 'estimated cost of 7 Targets')}</span></div>
    </div>
    <p class="source">${T(
      'Mismo panel y misma fecha. El coste es una estimación: 161 sesiones aún no tenían regla de precio.',
      'Same dashboard, same date. The cost is an estimate: 161 sessions had no price rule yet.'
    )}</p>

    <div class="gallery">
      ${shot('srv-target-detail.webp', [136, 57, 1158, 843],
        T(
          'Detalle de un Target en el servidor: milestones con sus workflows, pasos, tokens y coste, releases y registro del planner',
          'A Target’s detail on the server: milestones with their workflows, steps, tokens and cost, releases and the planner log'
        ),
        T(
          '<b>Targets.</b> Cada objetivo con sus milestones, los workflows de cada uno con pasos, tokens y coste, los releases y el registro del planner.',
          '<b>Targets.</b> Each goal with its milestones, each one’s workflows with steps, tokens and cost, the releases and the planner log.'
        ),
        { cls: 'wide' })}
      ${shot('srv-activity.webp', [116, 140, 1198, 620],
        T(
          'Activity across the fleet: filtros por fecha, usuario, instancia, agente, sandbox, workflow y tipo de evento, con indicadores de eventos, instancias, workflows, fallos, tokens y coste',
          'Activity across the fleet: filters by date, user, instance, agent, sandbox, workflow and event kind, with figures for events, instances, workflows, failures, tokens and cost'
        ),
        T(
          '<b>Activity.</b> Filtros por fecha, usuario, instancia, agente, sandbox y workflow.',
          '<b>Activity.</b> Filters by date, user, instance, agent, sandbox and workflow.'
        ))}
      ${shot('srv-workflows.webp', [136, 100, 1158, 600],
        T(
          'Tabla de workflows en el servidor con Target, usuario, agente, sandbox, estado, pasos, tokens y coste estimado',
          'The server’s workflows table with Target, user, agent, sandbox, status, steps, tokens and estimated cost'
        ),
        T(
          '<b>Workflows en vivo.</b> Quién, con qué agente, en qué paso va y cuánto lleva gastado.',
          '<b>Live workflows.</b> Who, with which agent, which step it is on and what it has spent so far.'
        ))}
      ${shot('srv-tokens.webp', [136, 56, 1158, 620],
        T(
          'Uso de tokens de un workflow: conversación principal y pasos standalone por separado, con contexto, turnos y coste',
          'A workflow’s token usage: the main conversation and the standalone steps apart, with context, turns and cost'
        ),
        T(
          '<b>Tokens por sesión.</b> La conversación principal y cada paso standalone, por separado.',
          '<b>Tokens per session.</b> The main conversation and each standalone step, apart.'
        ))}
      ${shot('srv-pricing.webp', [136, 150, 1158, 620],
        T(
          'Tabla Token pricing con precio de input, output, cache read y cache write por agente y modelo',
          'The Token pricing table with input, output, cache read and cache write prices per agent and model'
        ),
        T(
          '<b>Token pricing.</b> Tu tabla de precios por agente y modelo. Lo que no tiene precio aparece como desconocido, nunca como $0.',
          '<b>Token pricing.</b> Your own price table per agent and model. Usage without a price shows as unknown, never as $0.'
        ))}
      ${shot('srv-users.webp', [116, 140, 1198, 760],
        T(
          'Pantalla Users: invitación por correo con rol, activación con enlace de contraseña o Sign in with Google, y la lista de roles',
          'The Users screen: invitation by email with a role, activation by password link or Sign in with Google, and the list of roles'
        ),
        T(
          '<b>Users.</b> Cuentas solo por invitación, con enlace de contraseña o Sign in with Google.',
          '<b>Users.</b> Invite-only accounts, with a password link or Sign in with Google.'
        ))}
      ${shot('srv-roles.webp', [116, 74, 1198, 760],
        T(
          'Editor de un rol con permisos separados para ver toda la actividad o solo la propia, gestionar usuarios y aprobar dispositivos',
          'A role editor with separate permissions to view all activity or only your own, manage users and approve devices'
        ),
        T(
          '<b>Roles.</b> Permisos finos: ver toda la actividad o solo la propia, aprobar dispositivos, y qué puede hacer cada persona en su hub.',
          '<b>Roles.</b> Fine-grained permissions: view all activity or only your own, approve devices, and what each person may do on their hub.'
        ))}
      ${shot('srv-remote.webp', [116, 140, 1198, 760],
        T(
          'Remote control: clientes conectados con sus agentes instalados y dispositivos vinculados con botón Revoke',
          'Remote control: connected clients with their installed agents, and linked devices with a Revoke button'
        ),
        T(
          '<b>Remote control.</b> Hubs conectados con sus agentes instalados, dispositivos que puedes revocar y workflows creados desde el servidor, siempre en Docker.',
          '<b>Remote control.</b> Connected hubs with their installed agents, devices you can revoke, and workflows created from the server, always in Docker.'
        ))}
      ${shot('hub-link.webp', [116, 110, 640, 402],
        T(
          'Ajuste Optional server connection del hub: estado connected, Remote Sync activo y botón Disconnect this device',
          'The hub’s Optional server connection setting: status connected, Remote Sync on and a Disconnect this device button'
        ),
        T(
          '<b>Vincular un hub.</b> Lo apruebas en el navegador; el hub nunca recibe tu contraseña.',
          '<b>Linking a hub.</b> You approve it in the browser; the hub never receives your password.'
        ))}
    </div>

    <div class="split even" style="margin-top:44px">
      <div class="prose">
        <p>${T(
          '<strong>Agent Resources.</strong> Un catálogo compartido de templates, TCP tools, RCI y pipelines. Eliges qué roles pueden sincronizar cada elemento con su hub.',
          '<strong>Agent Resources.</strong> A shared catalog of templates, TCP tools, RCI and pipelines. You choose which roles may sync each item to their hub.'
        )}</p>
        <p>${T(
          '<strong>Organizaciones aisladas.</strong> Un servidor aloja varias organizaciones, cada una con su propio archivo de base de datos, sus usuarios, sus roles y sus precios.',
          '<strong>Isolated organizations.</strong> One server hosts several organizations, each with its own database file, users, roles and prices.'
        )}</p>
      </div>
      <div class="prose">
        <p>${T(
          '<strong>Estimación antes de lanzar.</strong> Al crear o programar un workflow remoto, el servidor da un rango de coste a partir de ejecuciones anteriores comparables.',
          '<strong>An estimate before you launch.</strong> When you create or schedule a remote workflow, the server gives a cost range based on comparable past runs.'
        )}</p>
        <p>${T(
          '<strong>Telemetry export.</strong> Trazas y métricas por OTLP a cualquier backend OpenTelemetry, sin prompts ni conversaciones salvo que tú actives el envío de contenido.',
          '<strong>Telemetry export.</strong> Traces and metrics over OTLP to any OpenTelemetry backend, without prompts or conversations unless you turn on sending content.'
        )}</p>
      </div>
    </div>

    <div class="note">
      <b>${T('Qué recibe el servidor', 'What the server receives')}</b>
      <p>${T(
        'Al vincular un hub aceptas que el servidor reciba su actividad y el texto completo de las conversaciones. No se envían los secretos de los hooks, los hashes de acceso ni las instrucciones y los directorios de un Target. Si el servidor es el tuyo, esos datos se quedan en él.',
        'By linking a hub you accept that the server receives its activity and the full text of the conversations. Hook secrets, access hashes and a Target’s instructions and directories are not sent. If the server is yours, that data stays on it.'
      )}</p>
    </div>
  </div>
</section>

<section id="empezar">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">${T('Empezar', 'Get started')}</p>
      <h2>${T('Todo corre en tu máquina. El servidor desplegado es opcional.', 'Everything runs on your machine. The deployed server is optional.')}</h2>
      <p class="lede">${T(
        'Clonas el repositorio y lo arrancas. Solo hay que pedir acceso si quieres usar targetworkflows.com, un target-server que ya está desplegado.',
        'You clone the repository and start it. You only need to request access if you want to use targetworkflows.com, a target-server that is already deployed.'
      )}</p>
    </div>

    <div class="ways">
      <div class="way" style="--k:var(--k-agent)">
        <span class="tag">${T('SIN PEDIR ACCESO', 'NO ACCESS REQUEST')}</span>
        <h3>${T('Solo el hub', 'Just the hub')}</h3>
        <p>${T('Workflows, Targets, pipelines, memoria, MCP y skills. Funciona completo sin ningún servidor.', 'Workflows, Targets, pipelines, memory, MCP and skills. It works in full without any server.')}</p>
<pre>git clone https://github.com/EnmaSuamkf/target.git
cd target
npm run target:install
npm start</pre>
        <p class="where">http://127.0.0.1:8893</p>
      </div>
      <div class="way" style="--k:var(--k-standalone)">
        <span class="tag">${T('SIN PEDIR ACCESO', 'NO ACCESS REQUEST')}</span>
        <h3>${T('El hub y tu propio servidor', 'The hub and your own server')}</h3>
        <p>${T('El mismo panel, usuarios, roles y costes, en tu máquina o en tu infraestructura. En el hub pulsas «Connect with my server» y pones tu dirección.', 'The same dashboard, users, roles and costs, on your machine or your infrastructure. In the hub you press “Connect with my server” and enter your address.')}</p>
<pre>git clone https://github.com/EnmaSuamkf/target-server.git
cd target-server
npm ci
npm run ui:install
export TARGET_DEVICE_LINKING_MODE=optional
npm start</pre>
        <p class="where">http://127.0.0.1:8900</p>
      </div>
      <div class="way hosted" style="--k:var(--s-waiting)">
        <span class="tag">${T('CON ACCESO', 'WITH ACCESS')}</span>
        <h3>targetworkflows.com</h3>
        <p>${T('Un target-server ya desplegado, para no montar el tuyo. Instalas el hub igual que en la primera opción y lo vinculas a esta dirección. Las cuentas son por invitación.', 'A target-server that is already deployed, so you do not set up your own. You install the hub as in the first option and link it to this address. Accounts are by invitation.')}</p>
        <div class="pair"><a class="btn ghost" href="#acceso">${T('Pedir acceso', 'Request access')}</a><a class="login" href="/login">${T('Ya tengo cuenta: entrar', 'I have an account: log in')}</a></div>
        <p class="where">https://targetworkflows.com</p>
      </div>
    </div>
    <p class="aside" style="margin-top:20px">${T(
      'Necesitas Node 24 y al menos un agente instalado. Docker es opcional. El servidor crea una cuenta de administrador inicial que está en su README; cambia la contraseña al entrar. El instalador del hub deja listos <a href="#mcp">el servidor MCP y las cuatro skills</a>.',
      'You need Node 24 and at least one agent installed. Docker is optional. The server creates an initial administrator account, listed in its README; change the password when you sign in. The hub installer leaves <a href="#mcp">the MCP server and the four skills</a> ready.'
    )}</p>
  </div>
</section>

<section id="opensource" class="band">
  <div class="wrap">
    <div class="sec-head">
      <p class="eyebrow">Open source</p>
      <h2>${T('Pruébalo, rómpelo y ayúdanos a mejorarlo', 'Try it, break it and help us improve it')}</h2>
      <p class="lede">${T(
        'Target y target-server son proyectos open source con licencia MIT. Todo el mundo está invitado a usarlos y a colaborar, con código o sin él.',
        'Target and target-server are open source projects under the MIT license. Everyone is invited to use them and to contribute, with or without code.'
      )}</p>
    </div>
    <div class="split even">
      <ul class="collab">
        <li><b>${T('Pruébalo y cuéntanos', 'Try it and tell us')}</b><span>${T('Lanza un workflow en un proyecto tuyo y di qué te ha costado entender.', 'Run a workflow on a project of yours and say what was hard to understand.')}</span></li>
        <li><b>${T('Abre un issue', 'Open an issue')}</b><span>${T('Un fallo, una idea o una pregunta. El registro del paso y sus notas ayudan mucho.', 'A bug, an idea or a question. The step log and its notes help a lot.')}</span></li>
        <li><b>${T('Envía un pull request', 'Send a pull request')}</b><span>${T('Código, documentación o traducciones. La guía está en CONTRIBUTING.md.', 'Code, documentation or translations. The guide is in CONTRIBUTING.md.')}</span></li>
        <li><b>${T('Comparte tus pipelines y plantillas', 'Share your pipelines and templates')}</b><span>${T('Se exportan como JSON y otra persona los importa en su hub.', 'They export as JSON and someone else imports them into their hub.')}</span></li>
      </ul>
      <div class="stack">
        <a class="repo" href="${REPO_URL}" target="_blank" rel="noopener"><b>EnmaSuamkf/target</b><span>${T('El hub: workflows, Targets, pipelines, MCP y skills.', 'The hub: workflows, Targets, pipelines, MCP and skills.')}</span></a>
        <a class="repo" href="${SERVER_REPO_URL}" target="_blank" rel="noopener"><b>EnmaSuamkf/target-server</b><span>${T('El servidor: actividad, costes, usuarios, roles y control remoto.', 'The server: activity, costs, users, roles and remote control.')}</span></a>
        <p class="links"><a href="${REPO_URL}/issues" target="_blank" rel="noopener">${T('Issues del hub', 'Hub issues')}</a><a href="${SERVER_REPO_URL}/issues" target="_blank" rel="noopener">${T('Issues del servidor', 'Server issues')}</a><a href="${LICENSE_URL}" target="_blank" rel="noopener">${T('Licencia MIT', 'MIT license')}</a></p>
      </div>
    </div>
  </div>
</section>

<section id="acceso">
  <div class="wrap">
    <div class="split even">
      <div class="stack">
        <div class="sec-head" style="margin-bottom:0">
          <p class="eyebrow">targetworkflows.com · ${T('opcional', 'optional')}</p>
          <h2>${T('¿Prefieres un servidor ya desplegado?', 'Prefer a server that is already deployed?')}</h2>
          <p class="lede">${T(
            'Pide acceso a targetworkflows.com. Para usar Target en local, solo o con tu propio servidor, <a href="#empezar">no hace falta</a>.',
            'Request access to targetworkflows.com. To use Target locally, alone or with your own server, <a href="#empezar">you do not need it</a>.'
          )}</p>
        </div>
        <ol class="seq">
          <li><span>${T('<b>Envías la solicitud.</b> Llega por correo al equipo de Target.', '<b>You send the request.</b> It reaches the Target team by email.')}</span></li>
          <li><span>${T('<b>Un administrador te invita</b> con el rol que te toca. Activas la cuenta con un enlace de contraseña o con Google.', '<b>An administrator invites you</b> with your role. You activate the account with a password link or with Google.')}</span></li>
          <li><span>${T('<b>Vinculas tu hub</b> con «Connect with my server» y lo apruebas en el navegador.', '<b>You link your hub</b> with “Connect with my server” and approve it in the browser.')}</span></li>
        </ol>
      </div>

      <div class="form-panel">
        <noscript><p class="form-foot">${T('Para enviar esta solicitud necesitas JavaScript. Sin él, el formulario no se muestra.', 'To send this request you need JavaScript. Without it, the form is not shown.')}</p></noscript>
        <form class="form" id="access-form" novalidate method="post" action="/api/access-requests">
          <div class="field">
            <label for="f-name">${T('Nombre', 'Name')}</label>
            <input id="f-name" name="name" type="text" maxlength="${ACCESS_FIELDS.name.max}" autocomplete="name" required aria-describedby="err-name">
            <p class="field-error" id="err-name" aria-live="polite"></p>
          </div>
          <div class="field">
            <label for="f-business">${T('Empresa o equipo', 'Company or team')}</label>
            <input id="f-business" name="business" type="text" maxlength="${ACCESS_FIELDS.business.max}" autocomplete="organization" required aria-describedby="err-business">
            <p class="field-error" id="err-business" aria-live="polite"></p>
          </div>
          <div class="field">
            <label for="f-email">${T('Correo', 'Email')}</label>
            <input id="f-email" name="email" type="email" maxlength="${ACCESS_FIELDS.email.max}" autocomplete="email" required aria-describedby="err-email">
            <p class="field-error" id="err-email" aria-live="polite"></p>
          </div>
          <div class="field">
            <label for="f-phone">${T('Teléfono <small>(opcional)</small>', 'Phone <small>(optional)</small>')}</label>
            <input id="f-phone" name="phone" type="tel" maxlength="${ACCESS_FIELDS.phone.max}" autocomplete="tel" aria-describedby="err-phone">
            <p class="field-error" id="err-phone" aria-live="polite"></p>
          </div>
          <div class="field">
            <label for="f-use">${T('¿Qué quieres construir con agentes?', 'What do you want to build with agents?')}</label>
            <textarea id="f-use" name="use" rows="4" maxlength="${ACCESS_FIELDS.use.max}" required aria-describedby="err-use"></textarea>
            <p class="field-error" id="err-use" aria-live="polite"></p>
          </div>
          <div class="trap" aria-hidden="true">
            <label for="f-website">${honeypotLabel}</label>
            <input id="f-website" name="${HONEYPOT_FIELD}" type="text" tabindex="-1" autocomplete="off">
          </div>
          <button class="btn" type="submit" disabled>${T('Enviar solicitud', 'Send request')}</button>
          <p class="form-status" id="form-status" role="status" aria-live="polite"></p>
          <p class="privacy">${privacy}</p>
          <p class="form-foot">${T('Te respondemos por correo.', 'We reply by email.')}</p>
        </form>
        <div class="form-done" id="access-done" hidden tabindex="-1">
          <p id="access-done-text"></p>
        </div>
      </div>
    </div>
  </div>
</section>

</main>

<footer class="end">
  <div class="wrap">
    <p>${T('Target y target-server son open source, con licencia MIT.', 'Target and target-server are open source, under the MIT license.')}</p>
    <p class="links">
      <a href="${REPO_URL}" target="_blank" rel="noopener">${T('Target en GitHub', 'Target on GitHub')}</a>
      <a href="${SERVER_REPO_URL}" target="_blank" rel="noopener">${T('target-server en GitHub', 'target-server on GitHub')}</a>
      <a href="${LICENSE_URL}" target="_blank" rel="noopener">${T('Licencia MIT', 'MIT license')}</a>
      <a href="${CONTRIBUTING_URL}" target="_blank" rel="noopener">${T('Cómo contribuir', 'How to contribute')}</a>
      <a href="/login">${T('Entrar', 'Log in')}</a>
    </p>
  </div>
</footer>

<script type="application/json" id="landing-data">${pageDataJson}</script>
<script type="module" src="${ASSETS_PATH}/page.js"></script>
</body>
</html>
`;
}
