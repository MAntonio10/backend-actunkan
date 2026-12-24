import { OmitType, PartialType } from '@nestjs/mapped-types';
import { CreateUsuarioDto } from './create-usuario.dto';
import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Sin `contrasena` a propósito: cambiarla tiene permiso propio
 * (`Configuracion.CambiarContrasena`) y con `Usuarios.Editar` no basta.
 */
export class UpdateUsuarioDto extends PartialType(
  OmitType(CreateUsuarioDto, ['contrasena'] as const),
) {
  @IsOptional()
  @IsBoolean({
    message: 'El campo anulado debe ser un valor booleano (true/false).',
  })
  anulado?: boolean;
}
