import { ApiError, badRequest } from "../errors.js";

/**
 * V-06 · Error de multer con el fichero en MEMORIA: siempre es de lo que envió el cliente (delimitador que no
 * corresponde, cuerpo cortado, campo de más o fichero demasiado grande), nunca un 500.
 */
export function asUploadError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if ((err as { code?: unknown }).code === "LIMIT_FILE_SIZE") {
    return new ApiError(413, "file_too_large", "El archivo supera el tamaño máximo");
  }
  return badRequest("El formulario con el archivo está mal formado: vuelve a enviarlo");
}
