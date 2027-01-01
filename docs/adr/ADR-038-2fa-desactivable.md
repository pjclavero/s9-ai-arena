# ADR-038 · La verificación en dos pasos se puede apagar en toda la plataforma

**Estado:** ACEPTADO (2027-01-01, decisión del operador) · **Ámbito:** API y web. Sin migración.

## Contexto

El operador quiere entrar sólo con email y contraseña, y que lo demás quede desactivado sin borrarse.

## Decisión

- Ajuste `accounts.two_factor_enabled`, en Administración → Ajustes. Vale para la petición siguiente, sin reiniciar. Cambiarlo pide la contraseña del administrador.
- Apagado, no se pide segundo factor en ninguna operación: ni al entrar, ni al confirmar acciones críticas, ni al usar el kit de recuperación. Tampoco se puede activar ni dar de baja en una cuenta (409 `two_factor_off`), y la web deja de ofrecerla y de avisar de que falta.
- No se borra nada: cada cuenta conserva su secreto y sus códigos. Al encenderlo se vuelven a pedir.
- De fábrica está encendido: la 2FA sigue siendo voluntaria para cada cuenta. Un valor guardado que no se entiende cuenta como encendido.

## Consecuencias

Con el ajuste apagado, una contraseña filtrada basta para entrar en cualquier cuenta, también en la de administrador. Siguen vigentes la política de contraseñas, el bloqueo por intentos fallidos y la contraseña en las acciones críticas.
