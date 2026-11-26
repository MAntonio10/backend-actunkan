import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Lo que trae el QR del pase: el número impreso y, si lo emitió una taquilla, cuál. */
export class BuscarPorQrDto {
  @IsNotEmpty({ message: 'El número del QR es obligatorio.' })
  @IsString({ message: 'El número del QR debe ser una cadena de texto.' })
  @MaxLength(30, { message: 'El número del QR no puede exceder 30 caracteres.' })
  numeroTicket: string;

  @IsOptional()
  @IsString({ message: 'El dispositivo debe ser una cadena de texto.' })
  @MaxLength(64, { message: 'El dispositivo no puede exceder 64 caracteres.' })
  dispositivo?: string;
}
