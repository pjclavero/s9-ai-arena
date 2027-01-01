/**
 * Tamaño máximo de un mensaje de un bot, en bytes. Los mensajes legítimos de `arena/1` ocupan unos pocos KB: el tope va
 * muy por encima a propósito. Si se supera, se cierra la conexión de ese bot (código 1009) y se aplica la regla de
 * desconexión de siempre.
 */
export const MAX_BOT_MESSAGE_BYTES = 1_048_576;
