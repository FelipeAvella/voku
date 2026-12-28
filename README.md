# Voku

Dictado por voz global, 100 % local y privado para **Windows** y **macOS**, impulsado por **Parakeet Ultra** o **Cohere Transcribe 2.0**, según el modelo que elijas, y **Silero VAD** vía [`transcribe-cpp`](https://github.com/handy-computer/transcribe.cpp).

Parte de la familia de herramientas de **Synkru**.

## Características principales

- **Atajo global de 2 teclas:** `Alt + H` en Windows y `⌥ Option + H` en macOS (personalizable; `Esc` cancela mientras grabas). Soporta modo *un toque* o *mantener presionado*.
- **100 % local y acelerado por GPU:** Usa **Parakeet Ultra** (multilingüe: español, inglés y 23 idiomas más) y **Silero VAD v6.2** sobre **Vulkan** (Windows) o **Metal** (Apple Silicon). Si ya tienes los modelos descargados en `~/.t3/userdata/speech/models/`, Voku los reutiliza sin duplicar espacio; si no, los descarga de Hugging Face.
- **Tres modelos según tu equipo:** *Liviano* (319 MB) usa Cohere Transcribe 2.0 Nano, el más rápido, con 14 idiomas; *Equilibrado* (706 MB) usa Parakeet Ultra, con 25; *Máxima precisión* (1,5 GB) usa Cohere Transcribe 2.0, que se equivoca menos, pero es más lento. Solo el *Equilibrado* recibe tu diccionario mientras escucha; en los otros dos se corrigen los alias. Voku solo descarga de Hugging Face, comprueba cada redirección y no carga ningún archivo cuyo SHA-256 no sea el original, tampoco los copiados a mano.
- **Consumo mínimo en reposo:** El motor de voz corre en un proceso trabajador aislado (`utilityProcess`) que **no se carga al abrir la app**. Se levanta en paralelo mientras empiezas a hablar y se cierra por completo al reposar (configurable: inmediato, 30 s, 1 min o 3 min), devolviendo el 100 % de RAM y VRAM al sistema operativo.
- **Pegado automático preservando tu portapapeles:** Pega en cualquier campo de texto donde esté el cursor y restaura lo que tenías copiado instantes después.
- **Diccionario personal y limpieza de muletillas:** Envía tus términos al vocabulario nativo de Parakeet Ultra, corrige alias fonéticos y limpia vacilaciones vocales (`eh`, `mmm`, `uh`).
- **Actualizaciones integradas desde GitHub Releases:** La lista de versiones va firmada y Voku rechaza cualquier otra; además verifica el SHA-256, actualiza en su lugar y reinicia automáticamente tanto en Windows como en macOS.
- **Historial solo en tu equipo:** Guarda los últimos 100 dictados en texto plano en la carpeta de datos de Voku para volver a copiarlos. Bórralos cuando quieras en **Historial → Limpiar historial**.
- **Inicio automático al abrir sesión:** Configurable en Windows (minimizado en la bandeja) y macOS (en la barra de menú).

## Descarga e instalación

Descarga el instalador desde la última versión en [GitHub Releases](https://github.com/FelipeAvella/voku/releases/latest):

- **Windows:** `Voku-Setup-x.y.z.exe` (instalador recomendado) o `Voku-Portable-x.y.z.exe`.
- **macOS (Apple Silicon):** `Voku-x.y.z-arm64.dmg` — arrastra **Voku.app** a `/Applications`.
  - La primera vez concede permisos de **Micrófono** y **Accesibilidad** (para pegar con `⌘V`). Si macOS muestra aviso al ser una compilación open-source sin firma de pago, autorízala en **Ajustes del Sistema → Privacidad y seguridad → Abrir igualmente** o ejecuta `xattr -dr com.apple.quarantine "/Applications/Voku.app"`.

### Si el modelo no se descarga

Voku descarga los modelos al abrirse por primera vez, reanuda la descarga si se corta y verifica su SHA-256. Si tu red o antivirus la bloquea, hazlo a mano:

1. Descarga [`parakeet-ultra-Q8_0.gguf`](https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/a1539be1b849ea7463b88343e5277b373d0c4ea9/parakeet-ultra-Q8_0.gguf) y [`silero-vad-v6.2-F32.gguf`](https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/a9b2d61c20ae4ddf3644edb34969e8185a485448/silero-vad-v6.2-F32.gguf).
2. Muévelos, sin cambiarles el nombre, a `%APPDATA%\Voku\models` (Windows) o `~/Library/Application Support/Voku/models` (macOS). También puedes abrir la carpeta desde **Modelos → Abrir carpeta de modelos**.
3. Vuelve a la ventana de Voku: los reconoce y comprueba que sean los originales.

## Desarrollo y publicación

Requisitos: Node.js 22+.

```bash
npm install
npm test            # compila y ejecuta pruebas
npm run dev         # ejecuta en desarrollo, con ajustes propios (carpeta "Voku Dev")
npm run dist:win    # genera Setup y Portable para Windows
npm run dist:mac    # genera DMG y ZIP para macOS (ejecutar en Mac)
```

Para publicar desde tus equipos, sube la versión en `package.json`, genera los paquetes en cada sistema y ejecuta `npm run publish:github` en cada uno: el segundo envío conserva en `latest.json` lo que ya publicó el primero. Los paquetes de macOS necesitan la identidad de firma descrita en `scripts/after-pack.js`, y publicar desde cualquier equipo necesita la clave de actualizaciones descrita en `scripts/update-signing.mjs`. Guarda copia de esa clave: sin ella, las copias instaladas no aceptarían más actualizaciones.

Al empujar un tag `v*` (por ejemplo `git tag v0.3.1 && git push --tags`), GitHub Actions compila automáticamente Windows (`x64`) y macOS Apple Silicon (`arm64`), genera `latest.json` con firmas SHA-256 y publica la Release para que todas las instalaciones se actualicen en un clic. Para macOS necesita esa identidad en el entorno `release` del repositorio, en los secretos `VOKU_SIGNING_KEYCHAIN_BASE64` y `VOKU_SIGNING_KEYCHAIN_PASSWORD`, y la clave de actualizaciones en el entorno `update-signing`, en `VOKU_UPDATE_KEY`; sin ellos se detiene antes de publicar. Son dos entornos, cada uno con su aprobación, para que la clave de actualizaciones nunca esté en un equipo que ejecute dependencias de terceros.

## Licencia

[MIT](./LICENSE) — Synkru.
