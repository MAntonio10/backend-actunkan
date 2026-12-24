import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Request,
} from '@nestjs/common';
import { ConfiguracionService } from './configuracion.service';
import { CambiarContrasenaDto } from './dto/cambiar-contrasena.dto';
import { FijarCorrelativoDto } from './dto/fijar-correlativo.dto';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { obtenerEjecutor } from '../common/utils/ejecutor.util';

@Controller('configuracion')
export class ConfiguracionController {
  constructor(private readonly configuracionService: ConfiguracionService) {}

  @Get('correlativos')
  @RequirePermission('Configuracion', 'Ver')
  listarCorrelativos() {
    return this.configuracionService.listarCorrelativos();
  }

  @Patch('correlativos')
  @RequirePermission('Configuracion', 'Editar')
  fijarCorrelativo(@Body() dto: FijarCorrelativoDto, @Request() req: any) {
    return this.configuracionService.fijarCorrelativo(dto, obtenerEjecutor(req));
  }

  /** Lista mínima para elegir a quién cambiarle la contraseña, sin exigir `Usuarios.Ver`. */
  @Get('usuarios')
  @RequirePermission('Configuracion', 'CambiarContrasena')
  listarUsuarios() {
    return this.configuracionService.listarUsuarios();
  }

  @Patch('usuarios/:id/contrasena')
  @RequirePermission('Configuracion', 'CambiarContrasena')
  cambiarContrasena(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CambiarContrasenaDto,
    @Request() req: any,
  ) {
    return this.configuracionService.cambiarContrasena(
      id,
      dto,
      obtenerEjecutor(req),
    );
  }
}
