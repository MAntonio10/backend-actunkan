import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BitacoraService } from '../bitacora/bitacora.service';
import { EjecutorInfo } from '../common/utils/ejecutor.util';
import { getFechaUTC6 } from '../common/utils/date.util';
import {
  construirRespuestaPaginada,
  resolverPaginacion,
} from '../common/utils/paginacion.util';
import {
  ActualizarTarifaDto,
  ActualizarTarifaGuiaDto,
  ActualizarDuracionRecorridoDto,
} from './dto/actualizar-tarifa.dto';
import { QueryHistoricoDto } from './dto/query-historico.dto';

/** Única categoría a la que se le permite precio Q0. */
export const CODIGO_NINO_MENOR = 'nino_menor';
export const CODIGO_VISITANTE_ESPECIAL = 'visitante_especial';

/**
 * Categorías que entran sin pagar. Q0 sigue prohibido en el resto: un precio en
 * cero puesto por error pasaría desapercibido y descuadraría el arqueo sin que
 * nadie lo note, así que la excepción es explícita y corta.
 */
export const CODIGOS_GRATUITOS = [CODIGO_NINO_MENOR, CODIGO_VISITANTE_ESPECIAL];

const INCLUDE_TARIFA = {
  atraccion: { select: { id: true, codigo: true, nombre: true } },
  origen: { select: { id: true, codigo: true, nombre: true } },
  tipoVisitante: { select: { id: true, codigo: true, nombre: true } },
  tipoRecorrido: { select: { id: true, codigo: true, nombre: true } },
};

@Injectable()
export class TarifasService {
  constructor(private readonly prisma: PrismaService) {}

  private async obtenerNombreEjecutor(tx: any, ejecutor?: EjecutorInfo) {
    let nombreEjecutor = ejecutor?.email;
    if (ejecutor?.id) {
      const uEj = await tx.usuario.findUnique({ where: { id: ejecutor.id } });
      if (uEj) nombreEjecutor = uEj.nombre;
    }
    return nombreEjecutor;
  }

  /** Tarifas vigentes: las que no tienen cierre de vigencia. */
  async findVigentes() {
    return this.prisma.tarifa.findMany({
      where: { vigenteHasta: null, anulado: false },
      include: INCLUDE_TARIFA,
      orderBy: [
        { idAtraccion: 'asc' },
        { idOrigen: 'asc' },
        { idTipoVisitante: 'asc' },
      ],
    });
  }

  /** Historial completo, para auditar cuándo cambió cada precio. */
  async findHistorico(query?: QueryHistoricoDto) {
    const paginacion = resolverPaginacion(query);
    // Las guardas con `?` se conservan tal cual: hoy `?idAtraccion=0` no filtra
    // nada —no existe atracción con id 0— y debe seguir comportándose igual.
    const where = {
      ...(query?.idAtraccion ? { idAtraccion: query.idAtraccion } : {}),
      ...(query?.idOrigen ? { idOrigen: query.idOrigen } : {}),
    };

    const [datos, total] = await Promise.all([
      this.prisma.tarifa.findMany({
        where,
        include: INCLUDE_TARIFA,
        // El desempate por `id` cierra el orden: varias tarifas de la misma
        // atracción y origen pueden compartir `vigenteDesde`, y SQL Server no
        // garantiza un orden estable entre páginas sobre una clave repetida.
        orderBy: [
          { idAtraccion: 'asc' },
          { idOrigen: 'asc' },
          { vigenteDesde: 'desc' },
          { id: 'desc' },
        ],
        skip: paginacion.skip,
        take: paginacion.take,
      }),
      this.prisma.tarifa.count({ where }),
    ]);

    return construirRespuestaPaginada(datos, total, paginacion);
  }

  async findTarifaGuiaVigente() {
    const tarifa = await this.prisma.tarifaGuia.findFirst({
      where: { vigenteHasta: null },
      orderBy: { vigenteDesde: 'desc' },
    });

    if (!tarifa) {
      throw new NotFoundException(
        'No hay una tarifa vigente para el ticket de guía. Configure el catálogo de tarifas.',
      );
    }

    return tarifa;
  }

  /**
   * Editar un precio no actualiza la fila: cierra la vigencia de la tarifa actual y
   * crea una nueva. Así los tickets ya vendidos conservan el precio con el que se
   * emitieron y queda rastro de cuándo cambió.
   */
  async actualizarTarifa(dto: ActualizarTarifaDto, ejecutor?: EjecutorInfo) {
    return this.prisma.$transaction(async (tx) => {
      const tipoVisitante = await tx.tipoVisitante.findUnique({
        where: { id: dto.idTipoVisitante },
      });

      if (!tipoVisitante || tipoVisitante.anulado) {
        throw new BadRequestException(
          `El tipo de visitante con ID ${dto.idTipoVisitante} no existe o está anulado.`,
        );
      }

      if (
        dto.precio <= 0 &&
        !CODIGOS_GRATUITOS.includes(tipoVisitante.codigo)
      ) {
        throw new BadRequestException(
          `El precio de '${tipoVisitante.nombre}' debe ser mayor a 0. Solo las categorías gratuitas (niño menor de 7 años y visitante especial) admiten Q0.`,
        );
      }

      const idTipoRecorrido = dto.idTipoRecorrido ?? null;
      if (idTipoRecorrido) {
        const recorrido = await tx.tipoRecorrido.findUnique({
          where: { id: idTipoRecorrido },
        });
        if (!recorrido || recorrido.anulado) {
          throw new BadRequestException(
            'El tipo de recorrido no existe o está anulado.',
          );
        }
      }

      const ahora = getFechaUTC6();

      const vigente = await tx.tarifa.findFirst({
        where: {
          idAtraccion: dto.idAtraccion,
          idOrigen: dto.idOrigen,
          idTipoVisitante: dto.idTipoVisitante,
          idTipoRecorrido,
          vigenteHasta: null,
        },
      });

      if (vigente) {
        await tx.tarifa.update({
          where: { id: vigente.id },
          data: { vigenteHasta: ahora, fechaActualizacion: ahora },
        });
      }

      const nueva = await tx.tarifa.create({
        data: {
          idAtraccion: dto.idAtraccion,
          idOrigen: dto.idOrigen,
          idTipoVisitante: dto.idTipoVisitante,
          idTipoRecorrido,
          precio: new Prisma.Decimal(dto.precio),
          vigenteDesde: ahora,
          fechaCreacion: ahora,
          fechaActualizacion: ahora,
        },
        include: INCLUDE_TARIFA,
      });

      await BitacoraService.registrarEnTransaccion(tx, {
        idUsuario: ejecutor?.id,
        usuarioNombre: await this.obtenerNombreEjecutor(tx, ejecutor),
        accion: 'EDITAR_TARIFA',
        modulo: 'Tarifas',
        descripcion:
          `Tarifa de '${nueva.tipoVisitante.nombre}' en '${nueva.atraccion.nombre}' ` +
          `(${nueva.origen.nombre}${nueva.tipoRecorrido ? `, ${nueva.tipoRecorrido.nombre}` : ''}): ${vigente ? vigente.precio.toString() : 'sin tarifa previa'} -> ${dto.precio}.`,
      });

      return nueva;
    });
  }

  async actualizarTarifaGuia(
    dto: ActualizarTarifaGuiaDto,
    ejecutor?: EjecutorInfo,
  ) {
    if (dto.precio <= 0) {
      throw new BadRequestException(
        'El precio del ticket de guía debe ser mayor a 0.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const ahora = getFechaUTC6();

      const vigente = await tx.tarifaGuia.findFirst({
        where: { vigenteHasta: null },
      });
      if (vigente) {
        await tx.tarifaGuia.update({
          where: { id: vigente.id },
          data: { vigenteHasta: ahora, fechaActualizacion: ahora },
        });
      }

      const nueva = await tx.tarifaGuia.create({
        data: {
          precio: new Prisma.Decimal(dto.precio),
          vigenteDesde: ahora,
          fechaCreacion: ahora,
          fechaActualizacion: ahora,
        },
      });

      await BitacoraService.registrarEnTransaccion(tx, {
        idUsuario: ejecutor?.id,
        usuarioNombre: await this.obtenerNombreEjecutor(tx, ejecutor),
        accion: 'EDITAR_TARIFA_GUIA',
        modulo: 'Tarifas',
        descripcion: `Tarifa del ticket de guía: ${vigente ? vigente.precio.toString() : 'sin tarifa previa'} -> ${dto.precio}.`,
      });

      return nueva;
    });
  }

  /** Fija la duración de un tipo de recorrido en una atracción (crea o reemplaza). */
  async actualizarDuracionRecorrido(
    dto: ActualizarDuracionRecorridoDto,
    ejecutor?: EjecutorInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const [atraccion, tipo] = await Promise.all([
        tx.atraccion.findUnique({ where: { id: dto.idAtraccion } }),
        tx.tipoRecorrido.findUnique({ where: { id: dto.idTipoRecorrido } }),
      ]);
      if (!atraccion || atraccion.anulado) {
        throw new BadRequestException('La atracción no existe o está anulada.');
      }
      if (!tipo || tipo.anulado) {
        throw new BadRequestException(
          'El tipo de recorrido no existe o está anulado.',
        );
      }

      const ahora = getFechaUTC6();
      const clave = {
        idAtraccion: dto.idAtraccion,
        idTipoRecorrido: dto.idTipoRecorrido,
      };
      const previa = await tx.duracionRecorrido.findUnique({
        where: { idAtraccion_idTipoRecorrido: clave },
      });
      const guardada = await tx.duracionRecorrido.upsert({
        where: { idAtraccion_idTipoRecorrido: clave },
        create: {
          ...clave,
          minutos: dto.minutos,
          fechaCreacion: ahora,
          fechaActualizacion: ahora,
        },
        update: { minutos: dto.minutos, fechaActualizacion: ahora },
      });

      await BitacoraService.registrarEnTransaccion(tx, {
        idUsuario: ejecutor?.id,
        usuarioNombre: await this.obtenerNombreEjecutor(tx, ejecutor),
        accion: 'EDITAR_DURACION_RECORRIDO',
        modulo: 'Tarifas',
        descripcion: `Duración de '${tipo.nombre}' en '${atraccion.nombre}': ${previa ? `${previa.minutos} min` : 'sin definir'} -> ${dto.minutos} min.`,
      });

      return guardada;
    });
  }
}
