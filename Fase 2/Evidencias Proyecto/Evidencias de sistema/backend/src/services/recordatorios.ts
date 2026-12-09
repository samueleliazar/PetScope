import { Types } from 'mongoose';
import { Recordatorio } from '../models/Recordatorio';
import { enviarPush } from './push';

// Se avisa 12 horas y 1 hora antes del evento
const HORAS_ANTES = [12, 1];
// Las próximas dosis del historial guardan solo la fecha: se asume que el evento es a esta hora (Chile)
const HORA_DOSIS_CHILE = 9;
const HORA = 60 * 60 * 1000;

// Qué tipo de recordatorio genera cada tipo de registro del historial
const TIPO_POR_REGISTRO: Record<string, string> = {
  Vacuna: 'Vacuna',
  Tratamiento: 'Medicamento',
  Receta: 'Medicamento',
  Control: 'Tarea General',
};

interface DatosMascota {
  _id: Types.ObjectId;
  id_tutor: Types.ObjectId;
  nombre: string;
}

interface DatosEvento {
  _id: Types.ObjectId;
  tipo_registro: string;
  nombre: string;
  fecha_proxima_dosis?: Date | null;
}

// Momentos de aviso para un evento: 12 h y 1 h antes, solo los que aún no pasaron.
// Si ya no queda ninguno (el evento es en menos de 1 hora), se avisa ahora.
export function calcularAvisos(evento: Date, ahora = new Date()): Date[] {
  const futuros = HORAS_ANTES.map((h) => new Date(evento.getTime() - h * HORA)).filter((d) => d > ahora);
  return futuros.length > 0 ? futuros : [ahora];
}

// Fecha guardada como "solo fecha" (medianoche UTC) → ese día a la hora indicada, hora de Chile.
// Chile cambia entre UTC-3 y UTC-4 durante el año, por eso se calcula con la zona horaria real.
export function aHoraDeChile(fecha: Date, hora: number): Date {
  let instante = Date.UTC(fecha.getUTCFullYear(), fecha.getUTCMonth(), fecha.getUTCDate(), hora + 3);
  const horaLocal = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', hour: 'numeric', hourCycle: 'h23' }).format(instante)
  );
  instante += (hora - horaLocal) * HORA;
  return new Date(instante);
}

// Crea, actualiza o borra el recordatorio de un registro según su próxima dosis (HU15)
export async function sincronizarRecordatorioDeEvento(mascota: DatosMascota, evento: DatosEvento) {
  // Solo se tocan los que aún no se envían ni se resuelven
  const pendiente = await Recordatorio.findOne({
    id_evento: evento._id,
    estado: { $in: ['Pendiente', 'Pospuesto'] },
  });

  const proxima = evento.fecha_proxima_dosis;
  const tipo = TIPO_POR_REGISTRO[evento.tipo_registro];
  const momento = proxima ? aHoraDeChile(proxima, HORA_DOSIS_CHILE) : null;

  // Sin próxima dosis, tipo sin recordatorio (Peso) o fecha ya pasada → no debe haber recordatorio
  if (!proxima || !momento || !tipo || momento <= new Date()) {
    if (pendiente) await pendiente.deleteOne();
    return;
  }

  const [primerAviso, ...siguientes] = calcularAvisos(momento);
  const fechaTexto = proxima.toLocaleDateString('es-CL', { timeZone: 'UTC' });
  const titulo = `${evento.nombre} de ${mascota.nombre}`;
  const mensaje = `${mascota.nombre} tiene ${evento.nombre} programada para el ${fechaTexto}`;

  const datos = {
    titulo,
    mensaje,
    fecha_evento: momento,
    fecha_programada: primerAviso,
    avisos_pendientes: siguientes,
    estado: 'Pendiente',
    tipo_recordatorio: tipo,
  };

  if (pendiente) {
    pendiente.set(datos);
    await pendiente.save();
  } else {
    await Recordatorio.create({
      ...datos,
      id_mascota: mascota._id,
      id_tutor: mascota.id_tutor,
      id_evento: evento._id,
    });
  }
}

// Borra el recordatorio pendiente de un registro que se eliminó
export async function eliminarRecordatorioDeEvento(idEvento: Types.ObjectId) {
  await Recordatorio.deleteMany({
    id_evento: idEvento,
    estado: { $in: ['Pendiente', 'Pospuesto'] },
  });
}

const ESTADOS_POR_ENVIAR = ['Pendiente', 'Pospuesto'];
const MAXIMO_POR_VUELTA = 200;

// "En 12 horas: " / "En 1 hora: " (vacío si el evento es ahora o ya pasó)
function cuantoFalta(evento: Date, ahora: Date) {
  const horas = Math.round((evento.getTime() - ahora.getTime()) / HORA);
  if (horas >= 2) return `En ${horas} horas: `;
  if (horas === 1) return 'En 1 hora: ';
  return '';
}

// HU16: envía el push de los recordatorios cuya hora de aviso ya llegó.
// Lo llama Cloud Scheduler (ruta POST /tareas/recordatorios).
export async function enviarRecordatoriosPendientes() {
  const candidatos = await Recordatorio.find({
    estado: { $in: ESTADOS_POR_ENVIAR },
    fecha_programada: { $lte: new Date() },
  })
    .sort({ fecha_programada: 1 })
    .limit(MAXIMO_POR_VUELTA)
    .lean();

  let enviados = 0;
  for (const r of candidatos) {
    const ahora = new Date();
    // Avisos que quedan después de este (los que ya pasaron se saltan)
    // Mongoose tipa mal los arreglos de fechas; con .lean() llegan como Date normales
    const avisos = (r.avisos_pendientes ?? []) as unknown as Date[];
    const siguientes = avisos.filter((d) => d.getTime() > ahora.getTime());
    const cambios =
      siguientes.length > 0
        ? // Queda otro aviso: se reprograma y el recordatorio sigue pendiente
          { fecha_programada: siguientes[0], avisos_pendientes: siguientes.slice(1), fecha_entrega: ahora }
        : // Era el último aviso
          { estado: 'Enviado', avisos_pendientes: [], fecha_entrega: ahora };

    // Se actualiza ANTES de mandar el push y solo si nadie lo tomó antes (misma fecha_programada):
    // si dos llamadas llegan juntas, el aviso no se repite
    const tomado = await Recordatorio.findOneAndUpdate(
      { _id: r._id, estado: { $in: ESTADOS_POR_ENVIAR }, fecha_programada: r.fecha_programada },
      cambios
    );
    if (!tomado) continue;

    await enviarPush(r.id_tutor, {
      titulo: `🔔 ${r.titulo}`,
      cuerpo: `${cuantoFalta(new Date(r.fecha_evento), ahora)}${r.mensaje}`,
      datos: { idMascota: String(r.id_mascota), idRecordatorio: String(r._id) },
    });
    enviados++;
  }

  console.log(`Recordatorios enviados: ${enviados}`);
  return enviados;
}