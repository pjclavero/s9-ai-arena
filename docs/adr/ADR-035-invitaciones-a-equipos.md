# ADR-035 · A un equipo se entra aceptando, y quien invita no averigua nada

**Estado:** propuesto (2026-12-31; [TD-041](../roadmap/technical-debt.md#td-041), decidido por el operador el 2026-12-31) · **Ámbito:** `apps/api/src/services/{team-invitations,team-membership}.ts`, `apps/api/src/routes/teams.ts`, `apps/api/src/db/migrations.ts` (038), `apps/web/src/pages/{TeamsPage,TeamInvitations}.tsx` y `apps/api/openapi.yaml` (0.47.0)

## Contexto

El capitán metía a otra persona en su equipo escribiendo su correo, sin que ella dijera nada, y la respuesta revelaba si ese correo tenía cuenta. El operador pide invitaciones gestionadas desde la web: el capitán invita y cancela, la persona acepta o rechaza y puede irse, y el administrador gestiona los equipos. Sin servidor de correo, sin revelar cuentas y sin incorporar a nadie sin su consentimiento.

## Decisión

1. **Invitar no consulta si hay cuenta.** Se guarda el correo tal cual, así que la respuesta, el listado, los límites y el trabajo que hace el servidor son los mismos siempre. Invitar a quien ya está en el equipo también responde igual; a esa persona no se le enseña.
2. **Lo que cambia solo también delata.** Si una invitación rechazada desapareciera, el capitán sabría que hay alguien detrás. Para él sigue pendiente hasta que caduca o la cancela. Sólo aceptar se nota, y es decisión de la persona; la web se lo advierte antes.
3. **Aceptar exige un código que entrega quien invita.** La plataforma no comprueba que un correo sea de quien se registra con él: cualquiera podría crear una cuenta con el correo invitado y entrar en el equipo, donde se ve el código de los bots. El código (60 bits) se enseña una vez, sólo se guarda su huella y es igual de obligatorio para todos. Rechazar no lo pide.
4. **No hay alta directa, tampoco para el administrador.** Puede invitar como el capitán, y ver y cancelar invitaciones, renombrar, quitar miembros, cambiar de capitán y borrar.
5. **Salir aplica las reglas que ya tenían los torneos**, igual si es por decisión propia o porque lo quitan:
   - con las inscripciones abiertas, es retirar la autorización: sale la inscripción del equipo entero;
   - ya cerradas, la alineación es fija y sus bots terminan el torneo con ese equipo;
   - una inscripción antigua que no guardó su equipo lo deduce en vivo: hasta que ese torneo termine, 409.
   Sus bots dejan el equipo y siguen siendo suyos.
6. **El capitán no sale sin nombrar a otro**, que tiene que ser ya miembro. Si está solo, borra el equipo.
7. **Quien deja de mandar o sale pierde las invitaciones que creó.** Tiene sus códigos: con una a su propio correo, o a otra cuenta suya, volvería a entrar después de que lo echaran. Se cancelan al ceder la capitanía, aunque siga en el equipo, porque desde entonces ya no decide quién entra; y al salir, sea quien sea. Se borran por quién las creó, no por el correo: hacerlo por el correo diría de quién es. El capitán nuevo puede volver a invitar.
8. **Todo cambio de miembros bloquea antes el equipo** y se hace en una transacción, con su auditoría dentro. De dos respuestas a la vez a la misma invitación vale una.
9. **Límites contra abusos, fijos:** caduca a los 14 días, 20 pendientes por equipo (también cuentan las rechazadas), 30 invitaciones por hora y 20 códigos probados cada 15 minutos, por persona.
10. **La auditoría guarda identificadores**, nunca el correo invitado ni el código.

## Alternativas descartadas

- **Aceptar sin código:** bastaría con registrarse antes que la persona invitada con su correo.
- **Un enlace en vez de un código:** más cómodo, pero la persona ya ve la invitación en la web al entrar.
- **Comprobar el correo:** exige un servidor de correo, que el operador no quiere.
- **Avisar al capitán del rechazo:** revela que el correo tiene cuenta.

## Consecuencias

- El capitán no sabe si una invitación pendiente se ha rechazado, si el correo está mal escrito o si la persona no ha entrado todavía. Es el precio de no revelarlo.
- Quien registre una cuenta con un correo ajeno ve qué equipo ha invitado a ese correo y quién, y puede rechazarla. No puede entrar.
- El registro público sigue diciendo si un correo ya está en uso, con su propio límite por IP. Esta decisión no lo cambia.
- El correo invitado se guarda en claro en `team_invitations` hasta que se acepta, se cancela o, ya caducada, hasta que alguien crea otra invitación.
- Restaurar una copia puede devolver invitaciones canceladas después de ella; las que hubieran caducado siguen caducadas.
- Un capitán solo cuyo equipo ya jugó un torneo por equipos no puede salir ni borrar el equipo ([TD-090](../roadmap/technical-debt.md#td-090)).
- Las personas que ya estaban en un equipo siguen en él. La 038 no cambia ninguna membresía.
- Un administrador que no es del equipo se puede invitar a sí mismo. Si después pierde ese papel, su invitación sigue valiendo hasta que caduque (14 días); el capitán la ve entre las pendientes y puede cancelarla.
