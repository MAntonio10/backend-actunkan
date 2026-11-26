import { Body, Controller, Get, Patch, Request } from '@nestjs/common';
import { ConfiguracionService } from './configuracion.service';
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
}
