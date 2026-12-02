// Función de Vercel: /api/github-webhook (reutiliza el manejador del servidor)
// Importante: no leer req.body aquí; la firma del webhook se valida con el cuerpo crudo.
import { handler } from '../server.js';
export default handler;
