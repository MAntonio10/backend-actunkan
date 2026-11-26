import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BitacoraService } from '../bitacora/bitacora.service';
import { EjecutorInfo } from '../common/utils/ejecutor.util';
import { ANIO_SERIE_CONTINUA } from '../common/utils/correlativo.util';
import { SERIES_CUEVAS } from '../tickets/tickets.service';
import { FijarCorrelativoDto } from './dto/fijar-correlativo.dto';

@Injectable()
export class ConfiguracionService {
  constructor(private readonly prisma: PrismaService) {}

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
}
