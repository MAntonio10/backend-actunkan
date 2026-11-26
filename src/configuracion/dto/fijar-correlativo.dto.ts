import { IsIn, IsInt, Max, Min } from 'class-validator';
import { SERIES_CUEVAS } from '../../tickets/tickets.service';

export class FijarCorrelativoDto {
  @IsIn(SERIES_CUEVAS, {
    message: `La serie debe ser una de: ${SERIES_CUEVAS.join(', ')}.`,
  })
  serie: (typeof SERIES_CUEVAS)[number];

  /** Número con el que saldrá el próximo ticket de la serie. */
  @IsInt({ message: 'El número inicial debe ser un entero.' })
  @Min(1, { message: 'El número inicial debe ser al menos 1.' })
  @Max(99999999, { message: 'El número inicial excede el máximo permitido.' })
  inicio: number;
}
