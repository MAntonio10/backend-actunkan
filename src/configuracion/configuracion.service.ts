import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { SesionesService } from '../auth/sesiones.service';
import { PrismaService } from '../prisma/prisma.service';
import { BitacoraService } from '../bitacora/bitacora.service';
import { EjecutorInfo } from '../common/utils/ejecutor.util';
import { ANIO_SERIE_CONTINUA } from '../common/utils/correlativo.util';
import { getFechaUTC6 } from '../common/utils/date.util';
import { SERIES_CUEVAS } from '../tickets/tickets.service';
import { CambiarContrasenaDto } from './dto/cambiar-contrasena.dto';
import { FijarCorrelativoDto } from './dto/fijar-correlativo.dto';

@Injectable()
export class ConfiguracionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sesionesService: SesionesService,
  ) {}

  /** Próximo número de cada serie de las cuevas. */
  async listarCorrelativos() {
    const filas = await this.prisma.correlativo.findMany({
      where: { serie: { in: [...SERIES_CUEVAS] }, anio: ANIO_SERIE_CONTINUA },
    });
    return SERIES_CUEVAS.map((serie) => {
      const ultimo = filas.find((f) => f.serie === serie)?.ultimoNumero ?? 0;
      return { serie, ultimoNumero: ultimo, siguiente: ultimo + 1 };
    });
  }

  /**
   * Fija desde qué número sigue la serie. Nunca hacia atrás: un número ya
   * emitido (o ya fijado) volvería a salir y duplicaría folios.
   */
  async fijarCorrelativo(dto: FijarCorrelativoDto, ejecutor?: EjecutorInfo) {
    return this.prisma.$transaction(
      async (tx) => {
        const where = {
          serie_anio: { serie: dto.serie, anio: ANIO_SERIE_CONTINUA },
        };
        const actual = await tx.correlativo.findUnique({ where });
        const ultimo = actual?.ultimoNumero ?? 0;

        if (dto.inicio <= ultimo) {
          throw new BadRequestException(
            `La serie ${dto.serie} ya va en el ${ultimo}. El número inicial debe ser ${ultimo + 1} o mayor.`,
          );
        }

        await tx.correlativo.upsert({
          where,
          create: {
            serie: dto.serie,
            anio: ANIO_SERIE_CONTINUA,
            ultimoNumero: dto.inicio - 1,
          },
          update: { ultimoNumero: dto.inicio - 1 },
        });

        let usuarioNombre = ejecutor?.email;
        if (ejecutor?.id) {
          const u = await tx.usuario.findUnique({ where: { id: ejecutor.id } });
          if (u) usuarioNombre = u.nombre;
        }
        await BitacoraService.registrarEnTransaccion(tx, {
          idUsuario: ejecutor?.id,
          usuarioNombre,
          accion: 'FIJAR_CORRELATIVO',
          modulo: 'Configuracion',
          descripcion: `Serie ${dto.serie}: el próximo ticket pasa de ${ultimo + 1} a ${dto.inicio}.`,
        });

        return {
          serie: dto.serie,
          ultimoNumero: dto.inicio - 1,
          siguiente: dto.inicio,
        };
      },
      // Igual que la emisión: no puede colarse un folio entre leer y escribir.
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /** Usuarios activos, solo con lo necesario para identificarlos. */
  listarUsuarios() {
    return this.prisma.usuario.findMany({
      where: { anulado: false },
      select: { id: true, nombre: true, correo: true },
      orderBy: [{ nombre: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * Cambia la contraseña de un usuario —o la propia— sin código por correo.
   * Es la vía alterna para cuando el correo de restablecimiento no llega.
   */
  async cambiarContrasena(
    id: number,
    dto: CambiarContrasenaDto,
    ejecutor?: EjecutorInfo,
  ) {
    const usuario = await this.prisma.usuario.findUnique({ where: { id } });
    if (!usuario) {
      throw new NotFoundException(`No se encontró el usuario con ID ${id}.`);
    }
    if (usuario.anulado) {
      throw new BadRequestException(
        `El usuario '${usuario.nombre}' está anulado. Reactívelo antes de cambiar su contraseña.`,
      );
    }

    const contrasena = await bcrypt.hash(
      dto.contrasena,
      await bcrypt.genSalt(10),
    );
    const ejecutorBd = ejecutor?.id
      ? await this.prisma.usuario.findUnique({ where: { id: ejecutor.id } })
      : null;

    await this.prisma.$transaction(async (tx) => {
      await tx.usuario.update({
        where: { id },
        data: {
          contrasena,
          // Un código pedido antes permitiría volver a cambiarla por correo.
          codigoRestablecimiento: null,
          expiracionCodigo: null,
          fechaActualizacion: getFechaUTC6(),
        },
      });
      await BitacoraService.registrarEnTransaccion(tx, {
        idUsuario: ejecutor?.id,
        usuarioNombre: ejecutorBd?.nombre ?? ejecutor?.email,
        accion: 'CAMBIAR_CONTRASENA',
        modulo: 'Configuracion',
        descripcion:
          ejecutor?.id === id
            ? `El usuario '${usuario.nombre}' (${usuario.correo}) cambió su propia contraseña.`
            : `Se cambió la contraseña del usuario '${usuario.nombre}' (${usuario.correo}).`,
      });
    });

    // Igual que el restablecimiento por correo: las sesiones previas no sobreviven.
    const { revocadas } = await this.sesionesService.revocarTodas(
      id,
      'Cambio de contraseña desde Configuración',
    );

    return { id, sesionesCerradas: revocadas };
  }
}
