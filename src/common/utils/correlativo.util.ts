/**
 * Folios correlativos por serie y año.
 *
 * El contador es numérico, pero el folio que se persiste es **siempre texto**:
 * la serie es alfanumérica y configurable (`TCK` para tickets, `DON` para recibos
 * de donación), así que el orden alfabético de un folio no equivale al cronológico.
 * Para ordenar listados hay que usar la fecha o el id, nunca el folio.
 *
 * Debe llamarse dentro de una transacción con aislamiento `Serializable`: sin él,
 * dos emisiones concurrentes pueden leer el mismo último número.
 */
export async function generarCorrelativo(
  tx: any,
  serie: string,
  anio: number,
  digitos = 6,
  propuesto?: number,
): Promise<string> {
  const serieNormalizada = serie.toUpperCase();
  const numero = await tomarNumero(tx, serieNormalizada, anio, propuesto);
  return `${serieNormalizada}-${anio}-${String(numero).padStart(digitos, '0')}`;
}

/**
 * Cuánto puede adelantarse un número propuesto por una taquilla sobre el último
 * emitido. Corta un equipo con el contador corrupto (o manipulado) que, de lo
 * contrario, haría saltar la serie entera.
 */
export const MAX_ADELANTO_PROPUESTO = 1000;

/**
 * Siguiente número de la serie.
 *
 * `propuesto` es el que ya imprimió una taquilla sin conexión. Se respeta si nadie
 * lo usó todavía (es mayor que el último emitido); si otro equipo ya lo tomó, se
 * da el siguiente libre. Así dos taquillas que imprimieron el mismo número nunca
 * terminan con el mismo ticket.
 */
async function tomarNumero(
  tx: any,
  serie: string,
  anio: number,
  propuesto?: number,
): Promise<number> {
  const where = { serie_anio: { serie, anio } };

  if (!propuesto) {
    const correlativo = await tx.correlativo.upsert({
      where,
      create: { serie, anio, ultimoNumero: 1 },
      update: { ultimoNumero: { increment: 1 } },
    });
    return correlativo.ultimoNumero;
  }

  const actual = await tx.correlativo.findUnique({ where });
  const ultimo = actual?.ultimoNumero ?? 0;
  const numero =
    propuesto > ultimo && propuesto <= ultimo + MAX_ADELANTO_PROPUESTO
      ? propuesto
      : ultimo + 1;

  await tx.correlativo.upsert({
    where,
    create: { serie, anio, ultimoNumero: numero },
    update: { ultimoNumero: numero },
  });
  return numero;
}

/** Año reservado en `Correlativo` para las series continuas, que no reinician. */
export const ANIO_SERIE_CONTINUA = 0;

/**
 * Folio de una serie continua: `ERC-0001`. No lleva año, así que el contador
 * nunca reinicia (reiniciarlo duplicaría folios, que son únicos).
 * Mismas reglas de transacción que `generarCorrelativo`.
 */
export async function generarCorrelativoContinuo(
  tx: any,
  serie: string,
  digitos = 4,
  propuesto?: number,
): Promise<string> {
  const serieNormalizada = serie.toUpperCase();
  const numero = await tomarNumero(
    tx,
    serieNormalizada,
    ANIO_SERIE_CONTINUA,
    propuesto,
  );
  return `${serieNormalizada}-${String(numero).padStart(digitos, '0')}`;
}
