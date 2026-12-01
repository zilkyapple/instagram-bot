# Bot propio de Instagram

Responde automáticamente los DMs y los comentarios de una cuenta de Instagram (como ManyChat, pero propio).

## Qué hace (etapa 1)

- Responde DMs según palabras clave, o con una respuesta por defecto (como máximo 1 vez cada 12 h por persona).
- "Comentario a DM": si alguien comenta una palabra clave en un post o reel, le manda un DM privado y le responde el comentario en público.
- Páginas de política de privacidad (`/privacidad`) y borrado de datos (`/borrar-datos`), que Meta pide para publicar la app.

## Editar los mensajes

Todo está en `reglas.json`:

- `respuesta_por_defecto`: lo que contesta si el mensaje no coincide con ninguna palabra clave.
- `palabras_clave`: cada regla tiene
  - `nombre`: para reconocerla.
  - `activa`: `true` o `false`.
  - `donde`: `"dm"`, `"comentario"` o ambos.
  - `modo`: `contiene`, `exacto`, `palabra_completa`, `empieza_con` o `cualquiera`. No importan mayúsculas ni tildes.
  - `palabras`: la lista de palabras que la activan.
  - `respuesta_dm`: el mensaje privado (puede ser una lista; elige una al azar).
  - `respuesta_publica`: respuesta al comentario (opcional; si es lista, va rotando al azar).
  - `publicaciones`: opcional, ids de posts puntuales donde funciona la regla.

## Variables de entorno (en Render)

| Variable | Qué es |
| --- | --- |
| `VERIFY_TOKEN` | Una palabra secreta que inventás vos; la misma va en Meta al configurar el webhook |
| `APP_SECRET` | "Clave secreta de la app de Instagram" (Meta → tu app → Instagram → configuración de la API) |
| `IG_ACCESS_TOKEN` | El token que genera Meta para tu cuenta (dura 60 días) |
| `NOMBRE_NEGOCIO` | Aparece en la política de privacidad |
| `EMAIL_CONTACTO` | Opcional, aparece en la política de privacidad |
| `GRAPH_VERSION` | Opcional, por defecto `v25.0` |
| `GRAPH_BASE` | Opcional. `https://graph.instagram.com` (por defecto) o `https://graph.facebook.com` si el token es de inicio de sesión con Facebook |
| `SEND_NODE` | Opcional. `me` (por defecto) o el ID de la página / cuenta de Instagram desde donde se envían los mensajes |

## Webhook

- URL: `https://TU-SERVICIO.onrender.com/webhook`
- Campos a suscribir: `messages` y `comments`.

## Probar localmente

```
npm test
```
