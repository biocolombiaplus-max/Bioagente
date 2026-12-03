/**
 * Catálogo de sectores: se usa en el formulario de alta, clientes, propuestas y el asistente.
 * El id se guarda como "tipo de negocio" del asistente; kind es cómo se presenta el asistente ("…, consultorio de psicología").
 */
export type SectorGroup = "salud" | "social" | "negocio";
export interface Sector { id: string; label: string; group: SectorGroup; kind: string }

const S = (group: SectorGroup, id: string, label: string, kind: string): Sector => ({ id, label, group, kind });

export const SECTOR_CATALOG: Sector[] = [
  // ---- Salud ----
  S("salud", "laboratorio", "Laboratorio clínico", "laboratorio clínico"),
  S("salud", "clinica", "Clínica / IPS / Hospital", "clínica / IPS"),
  S("salud", "consultorio", "Medicina general / consultorio médico", "consultorio médico"),
  S("salud", "especialista", "Médico especialista", "consultorio de medicina especializada"),
  S("salud", "odontologia", "Odontología", "clínica odontológica"),
  S("salud", "ortodoncia", "Ortodoncia / estética dental", "consultorio de ortodoncia"),
  S("salud", "psicologia", "Psicología", "consultorio de psicología"),
  S("salud", "psiquiatria", "Psiquiatría", "consultorio de psiquiatría"),
  S("salud", "fisioterapia", "Fisioterapia y rehabilitación", "centro de fisioterapia y rehabilitación"),
  S("salud", "nutricion", "Nutrición y dietética", "consultorio de nutrición"),
  S("salud", "estetica", "Medicina estética", "centro de medicina estética"),
  S("salud", "dermatologia", "Dermatología", "consultorio de dermatología"),
  S("salud", "ginecologia", "Ginecología y obstetricia", "consultorio de ginecología"),
  S("salud", "pediatria", "Pediatría", "consultorio de pediatría"),
  S("salud", "optometria", "Optometría / óptica", "óptica y consultorio de optometría"),
  S("salud", "oftalmologia", "Oftalmología", "consultorio de oftalmología"),
  S("salud", "cardiologia", "Cardiología", "consultorio de cardiología"),
  S("salud", "ortopedia", "Ortopedia y traumatología", "consultorio de ortopedia"),
  S("salud", "urologia", "Urología", "consultorio de urología"),
  S("salud", "otorrino", "Otorrinolaringología", "consultorio de otorrinolaringología"),
  S("salud", "fonoaudiologia", "Fonoaudiología", "consultorio de fonoaudiología"),
  S("salud", "terapias", "Terapia ocupacional / respiratoria / del lenguaje", "centro de terapias"),
  S("salud", "enfermeria", "Enfermería / atención domiciliaria", "servicio de enfermería y atención domiciliaria"),
  S("salud", "imagenes", "Imágenes diagnósticas / radiología", "centro de imágenes diagnósticas"),
  S("salud", "cirugia", "Cirugía plástica", "consultorio de cirugía plástica"),
  S("salud", "fertilidad", "Fertilidad y reproducción", "centro de fertilidad"),
  S("salud", "medicina_alternativa", "Medicina alternativa / bioenergética", "centro de medicina alternativa"),
  S("salud", "quiropraxia", "Quiropraxia", "consultorio de quiropraxia"),
  S("salud", "podologia", "Podología", "consultorio de podología"),
  S("salud", "farmacia", "Droguería / farmacia", "droguería"),
  S("salud", "veterinaria", "Veterinaria", "clínica veterinaria"),
  S("salud", "ambulancias", "Ambulancias / atención prehospitalaria", "servicio de ambulancias"),
  S("salud", "salud_ocupacional", "Salud ocupacional / SST", "empresa de salud ocupacional"),
  S("salud", "auditoria", "Auditoría médica", "empresa de auditoría médica"),
  S("salud", "aseguradora", "EPS / medicina prepagada / aseguradora", "entidad de salud"),
  S("salud", "salud", "Otro servicio de salud", "empresa del sector salud"),
  // ---- Social ----
  S("social", "fundacion", "Fundación social", "fundación social"),
  S("social", "ong", "ONG / corporación sin ánimo de lucro", "organización sin ánimo de lucro"),
  S("social", "religiosa", "Iglesia / comunidad religiosa", "comunidad religiosa"),
  S("social", "comunitaria", "Organización comunitaria / cooperativa", "organización comunitaria"),
  // ---- Negocios ----
  S("negocio", "belleza", "Belleza y cuidado personal", "centro de belleza"),
  S("negocio", "confecciones", "Confecciones y moda", "empresa de confecciones y moda"),
  S("negocio", "calzado", "Calzado", "empresa de calzado"),
  S("negocio", "textil", "Textil", "empresa textil"),
  S("negocio", "restaurantes", "Restaurante / comidas", "restaurante"),
  S("negocio", "inmobiliaria", "Inmobiliaria", "inmobiliaria"),
  S("negocio", "educacion", "Educación / cursos", "institución educativa"),
  S("negocio", "juridico", "Servicios jurídicos / abogados", "firma de servicios jurídicos"),
  S("negocio", "tienda", "Tienda / comercio", "tienda"),
  S("negocio", "servicios", "Servicios profesionales", "empresa de servicios profesionales"),
  S("negocio", "general", "Otro", "empresa"),
];

export const GROUP_LABELS: Record<SectorGroup, string> = { salud: "🩺 Salud", social: "🤝 Fundaciones y organizaciones sociales", negocio: "🏪 Negocios y servicios" };

/** Busca un sector por id o por nombre (sin importar mayúsculas ni tildes). */
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
export function findSector(v: string | null | undefined): Sector | undefined {
  if (!v) return undefined;
  const n = norm(v);
  return SECTOR_CATALOG.find((x) => x.id === v || norm(x.label) === n)
    ?? (n.length >= 5 ? SECTOR_CATALOG.find((x) => norm(x.label).startsWith(n)) : undefined) // nombres anteriores (ej: "Clínica / IPS")
    ?? (n === "otro" ? SECTOR_CATALOG.find((x) => x.id === "general") : undefined);
}
export const sectorGroup = (v: string | null | undefined): SectorGroup => {
  const s = findSector(v);
  if (s) return s.group;
  return /salud|laborat|cl[ií]nic|consult|odont|m[eé]dic|ips|psic|terap|nutri|enferm|fisio/i.test(String(v ?? "")) ? "salud" : /fundaci|ong|social|iglesia/i.test(String(v ?? "")) ? "social" : "negocio";
};
