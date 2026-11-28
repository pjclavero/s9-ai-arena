-- V1 REPLAYS PR-6 (D-13) · Seleccion de replays para la copia de seguridad.
--
-- La decide la BD (replay_artifacts), no la fecha de modificacion de los ficheros.
--   * oficiales y protegidos publicados, SIEMPRE, sin limite de antiguedad;
--   * el resto de publicados, si se crearon dentro de la retencion de la copia (variable psql retention_days,
--     que backup.sh toma de REPLAY_RETENTION_DAYS);
--   * nada en papelera (trashed) ni purgado, ni parciales. .partial/ y .trash/ quedan fuera por construccion,
--     porque backup.sh solo copia los nombres canonicos <battle_id>.<intento>.s9r|s9v de la raiz del volumen.
-- Salida (psql -At), una linea por replay, "<battle_id> <intento> <tiene_vista 0|1>".
SELECT ra.battle_id || ' ' || ra.attempt || ' ' || (CASE WHEN ra.view_path IS NULL THEN '0' ELSE '1' END)
  FROM replay_artifacts ra
  JOIN battles b ON b.id = ra.battle_id
 WHERE ra.state = 'published'
   AND (ra.class = 'official' OR b.official OR ra.protected
        OR ra.created_at >= now() - make_interval(days => :retention_days))
 ORDER BY ra.battle_id;
