// botEngine.js
const sesiones = new Map();
const TTL_SESION_MS = 30 * 60 * 1000; // 30 minutos de inactividad

function obtenerSesion(sessionId) {
  const ahora = Date.now();
  let sesion = sesiones.get(sessionId);

  if (!sesion || ahora - sesion.ultimaActividad > TTL_SESION_MS) {
    sesion = {
      sessionId,
      historial: [],
      estadoReserva: null,
      ultimaActividad: ahora,
    };
    sesiones.set(sessionId, sesion);
  } else {
    sesion.ultimaActividad = ahora;
  }

  return sesion;
}

function agregarAlHistorial(sesion, role, content) {
  sesion.historial.push({ role, content });
  if (sesion.historial.length > 8) {
    sesion.historial = sesion.historial.slice(-8);
  }
}

async function analizarIntencionIA(mensaje, contextoNegocio, historial) {
  const hoyISO = new Date().toISOString().split("T")[0];
  const promptSistema = `Eres el analizador de intenciones de un centro de belleza en Chile.
Analiza el mensaje del cliente y devuelve SOLO un objeto JSON válido (sin markdown, sin texto extra) con esta estructura:
{
  "intencion": "agendar" | "consultar_citas" | "info_general",
  "servicio_detectado": "nombre exacto del servicio si lo mencionó o null",
  "profesional_detectado": "nombre del profesional si lo mencionó o null",
  "fecha_detectada": "YYYY-MM-DD si mencionó una fecha relativa o exacta (hoy es ${hoyISO}) o null"
}

Contexto del negocio (servicios y profesionales disponibles):
${JSON.stringify(contextoNegocio)}`;

  const response = await fetch(`${process.env.AI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.AI_API_KEY}`,
    },
    body: JSON.stringify({
      model: process.env.AI_MODEL,
      temperature: 0.1,
      messages: [
        { role: "system", content: promptSistema },
        ...historial.slice(-4),
        { role: "user", content: mensaje },
      ],
    }),
  });

  if (!response.ok) return { intencion: "info_general" };

  const data = await response.json();
  const raw = data.choices?.[0]?.message?.content || "{}";
  try {
    const limpio = raw.replace(/```json|```/g, "").trim();
    return JSON.parse(limpio);
  } catch {
    return { intencion: "info_general" };
  }
}

async function generarRespuestaConversacional(mensaje, contextoNegocio, historial) {
  const systemPrompt = `Eres la asistente virtual de un centro de belleza en Chile.
Tu público principal son personas de mediana edad con baja afinidad tecnológica:
- Usa un tono cálido, respetuoso, claro y paciente.
- Usa frases cortas, viñetas simples y evita tecnicismos.
- Responde ÚNICAMENTE usando los datos entregados en el CONTEXTO DEL NEGOCIO. Si algo no está ahí, indica amablemente que lo consultarás con recepción.
- Si el cliente muestra interés en agendar, recuérdale que puede escribir "agendar" o indicar qué tratamiento y día prefiere.

CONTEXTO DEL NEGOCIO:
${JSON.stringify(contextoNegocio)}`;

  const response = await fetch(`${process.env.AI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.AI_API_KEY}`,
    },
    body: JSON.stringify({
      model: process.env.AI_MODEL,
      temperature: 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        ...historial,
        { role: "user", content: mensaje },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`Error del proveedor IA (${response.status}): ${await response.text()}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "Disculpa, no pude procesar tu mensaje. ¿Podrías repetirlo?";
}

async function procesarMensajeBot(sessionId, mensaje, deps) {
  const sesion = obtenerSesion(sessionId);
  const texto = mensaje.trim();
  const textoLower = texto.toLowerCase();

  // Cancelar flujo en curso
  if (["cancelar", "salir", "menu", "menú", "inicio"].includes(textoLower) && sesion.estadoReserva) {
    sesion.estadoReserva = null;
    const resp =
      "Listo, hemos vuelto al inicio. 😊 ¿En qué te puedo ayudar hoy?\n\n1️⃣ Agendar una hora\n2️⃣ Consultar servicios y precios\n3️⃣ Revisar mis citas";
    agregarAlHistorial(sesion, "user", texto);
    agregarAlHistorial(sesion, "assistant", resp);
    return resp;
  }

  const contexto = await deps.obtenerContextoNegocio();

  // Si ya está dentro de un paso de reserva
  if (sesion.estadoReserva) {
    const respuestaFlujo = await manejarPasoReserva(sesion, texto, contexto, deps);
    agregarAlHistorial(sesion, "user", texto);
    agregarAlHistorial(sesion, "assistant", respuestaFlujo);
    return respuestaFlujo;
  }

  // Detectar intención
  let analisis = { intencion: "info_general" };
  if (textoLower === "1" || textoLower.includes("agendar") || textoLower.includes("reservar") || textoLower.includes("hora")) {
    analisis = await analizarIntencionIA(texto, contexto, sesion.historial);
    analisis.intencion = "agendar";
  } else if (textoLower === "3" || textoLower.includes("mis citas") || textoLower.includes("tengo hora")) {
    analisis.intencion = "consultar_citas";
  } else {
    analisis = await analizarIntencionIA(texto, contexto, sesion.historial);
  }

  // Iniciar agendamiento
  if (analisis.intencion === "agendar") {
    const procedimientos = contexto.procedimientos || [];
    if (procedimientos.length === 0) {
      return "Por el momento no tenemos servicios cargados en el sistema. Por favor intenta más tarde.";
    }

    const servEncontrado = analisis.servicio_detectado
      ? procedimientos.find((p) => p.nombre.toLowerCase().includes(analisis.servicio_detectado.toLowerCase()))
      : null;

    if (servEncontrado) {
      sesion.estadoReserva = {
        paso: "ELIGIENDO_FECHA",
        datos: {
          procedimiento: servEncontrado,
          profesional: null,
          fecha: analisis.fecha_detectada || null,
        },
      };

      if (analisis.fecha_detectada) {
        const respDirecta = await avanzarAHorarios(sesion, analisis.fecha_detectada, contexto, deps);
        agregarAlHistorial(sesion, "user", texto);
        agregarAlHistorial(sesion, "assistant", respDirecta);
        return respDirecta;
      }

      const resp = `¡Excelente elección! Has seleccionado *${servEncontrado.nombre}* ($${servEncontrado.precio}).\n\n¿Para qué fecha te gustaría agendar? (Ejemplo: *mañana*, *25/11* o *2026-11-25*)\n\n_(Escribe "cancelar" si deseas volver atrás)_`;
      agregarAlHistorial(sesion, "user", texto);
      agregarAlHistorial(sesion, "assistant", resp);
      return resp;
    }

    sesion.estadoReserva = {
      paso: "ELIGIENDO_SERVICIO",
      datos: { fechaPreseleccionada: analisis.fecha_detectada || null },
    };

    const lista = procedimientos
      .map((p, idx) => `*${idx + 1}.* ${p.nombre} — $${p.precio} (${p.duracionMinutos || 45} min)`)
      .join("\n");

    const resp = `Con gusto te ayudo a agendar tu hora. 🌸\n\nPor favor, responde con el **número** del tratamiento que deseas:\n\n${lista}\n\n_(Escribe "cancelar" para salir)_`;
    agregarAlHistorial(sesion, "user", texto);
    agregarAlHistorial(sesion, "assistant", resp);
    return resp;
  }

  // Consultar citas existentes
  if (analisis.intencion === "consultar_citas") {
    sesion.estadoReserva = { paso: "CONSULTANDO_CITAS_RUT_O_TELEFONO", datos: {} };
    const resp = "Para revisar tus citas agendadas, por favor escríbeme tu **número de teléfono** (ej: `912345678`) o tu **nombre completo**:";
    agregarAlHistorial(sesion, "user", texto);
    agregarAlHistorial(sesion, "assistant", resp);
    return resp;
  }

  // Conversación general con memoria
  const respuestaIA = await generarRespuestaConversacional(texto, contexto, sesion.historial);
  agregarAlHistorial(sesion, "user", texto);
  agregarAlHistorial(sesion, "assistant", respuestaIA);
  return respuestaIA;
}

async function avanzarAHorarios(sesion, fechaISO, contexto, deps) {
  const profesionales = contexto.profesionales || [];
  const profesionalAsignado = profesionales[0] || { id: "default", nombre: "Especialista de turno" };
  sesion.estadoReserva.datos.fecha = fechaISO;
  sesion.estadoReserva.datos.profesional = profesionalAsignado;

  const horasDisponibles = await deps.obtenerHorasDisponibles(fechaISO, profesionalAsignado.id);

  if (!horasDisponibles || horasDisponibles.length === 0) {
    sesion.estadoReserva.paso = "ELIGIENDO_FECHA";
    return `Lo siento, no quedan horas disponibles para el *${fechaISO}*. 😔\n\nPor favor, indícame otra fecha (ej: *26/11* o *2026-11-26*):`;
  }

  sesion.estadoReserva.paso = "ELIGIENDO_HORA";
  sesion.estadoReserva.datos.horasOpciones = horasDisponibles;

  const listaHoras = horasDisponibles.map((h, i) => `*${i + 1}.* ${h}`).join("\n");
  return `Estos son los horarios disponibles para el *${fechaISO}* con *${profesionalAsignado.nombre}*:\n\n${listaHoras}\n\nResponde con el **número** de la hora que te acomode más:`;
}

async function manejarPasoReserva(sesion, texto, contexto, deps) {
  const estado = sesion.estadoReserva;

  if (estado.paso === "ELIGIENDO_SERVICIO") {
    const idx = parseInt(texto, 10) - 1;
    const procedimientos = contexto.procedimientos || [];
    if (isNaN(idx) || !procedimientos[idx]) {
      return `Por favor, responde solo con un número del *1* al *${procedimientos.length}* para elegir tu servicio (o escribe *cancelar*).`;
    }

    estado.datos.procedimiento = procedimientos[idx];

    if (estado.datos.fechaPreseleccionada) {
      return await avanzarAHorarios(sesion, estado.datos.fechaPreseleccionada, contexto, deps);
    }

    estado.paso = "ELIGIENDO_FECHA";
    return `Has elegido *${procedimientos[idx].nombre}*. ✨\n\n¿Para qué fecha deseas agendar? Escríbela en formato día/mes (ejemplo: *24/11*) o año-mes-día (*2026-11-24*):`;
  }

  if (estado.paso === "ELIGIENDO_FECHA") {
    const fechaNormalizada = normalizarFechaChile(texto);
    if (!fechaNormalizada) {
      return "No logré entender esa fecha. 😊 Por favor escríbela así: *25/11* (día/mes) o *2026-11-25*:";
    }
    return await avanzarAHorarios(sesion, fechaNormalizada, contexto, deps);
  }

  if (estado.paso === "ELIGIENDO_HORA") {
    const idx = parseInt(texto, 10) - 1;
    const opciones = estado.datos.horasOpciones || [];
    if (isNaN(idx) || !opciones[idx]) {
      return `Por favor, elige un número válido entre *1* y *${opciones.length}*:`;
    }

    estado.datos.hora = opciones[idx];
    estado.paso = "PIDIENDO_NOMBRE";
    return `¡Perfecto! Reservaremos a las *${estado.datos.hora}*.\n\nPara finalizar, por favor escríbeme tu **nombre y apellido**:`;
  }

  if (estado.paso === "PIDIENDO_NOMBRE") {
    if (texto.length < 3) {
      return "Por favor, escribe tu nombre y apellido completos para registrar la cita:";
    }

    estado.datos.nombreCliente = texto;
    const resumen = estado.datos;

    await deps.crearCitaEnBD({
      clienteNombre: resumen.nombreCliente,
      telefono: sesion.sessionId || "SimuladorWeb",
      procedimientoId: resumen.procedimiento.id,
      procedimientoNombre: resumen.procedimiento.nombre,
      profesionalId: resumen.profesional.id,
      fecha: resumen.fecha,
      hora: resumen.hora,
    });

    sesion.estadoReserva = null;

    return `✅ **¡Tu cita ha sido agendada con éxito!**\n\n• **Cliente:** ${resumen.nombreCliente}\n• **Tratamiento:** ${resumen.procedimiento.nombre}\n• **Especialista:** ${resumen.profesional.nombre}\n• **Fecha:** ${resumen.fecha}\n• **Hora:** ${resumen.hora} hrs\n\nTe enviaremos un recordatorio el día anterior. ¡Te esperamos! 🌸`;
  }

  if (estado.paso === "CONSULTANDO_CITAS_RUT_O_TELEFONO") {
    const citas = await deps.buscarCitasCliente(texto);
    sesion.estadoReserva = null;

    if (!citas || citas.length === 0) {
      return `No encontré citas próximas asociadas a *"${texto}"*.\n\nSi deseas agendar una hora nueva, escribe **1** o **agendar**.`;
    }

    const listado = citas
      .map((c) => `• *${c.fecha}* a las *${c.hora}* — ${c.procedimientoNombre}`)
      .join("\n");

    return `Estas son tus próximas citas registradas:\n\n${listado}\n\n¿Te puedo ayudar en algo más?`;
  }

  sesion.estadoReserva = null;
  return "Disculpa, perdí el hilo de la reserva. ¿En qué te puedo ayudar?";
}

function normalizarFechaChile(entrada) {
  const limpio = entrada.toLowerCase().trim();
  const hoy = new Date();

  if (limpio === "hoy") {
    return hoy.toISOString().split("T")[0];
  }
  if (limpio === "mañana" || limpio === "manana") {
    const manana = new Date(hoy);
    manana.setDate(hoy.getDate() + 1);
    return manana.toISOString().split("T")[0];
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(limpio)) {
    return limpio;
  }

  const match = limpio.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/);
  if (match) {
    const dia = match[1].padStart(2, "0");
    const mes = match[2].padStart(2, "0");
    const anio = match[3]
      ? match[3].length === 2
        ? `20${match[3]}`
        : match[3]
      : String(hoy.getFullYear());
    return `${anio}-${mes}-${dia}`;
  }

  return null;
}

module.exports = { procesarMensajeBot };