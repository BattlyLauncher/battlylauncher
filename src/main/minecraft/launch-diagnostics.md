# Diagnóstico del arranque de Minecraft

Usa las señales del mismo intento y comprueba qué ocurrió después del aviso. Si el juego siguió adelante, busca el error que detuvo el arranque.

## Java y archivos en Windows

- **`spawn EPERM` al iniciar Java.** Comprueba que se pueda ejecutar el Java seleccionado en Battly y revisa el historial de protección. El código por sí solo no identifica al programa que impidió el inicio.
- **`spawn ENOENT` al iniciar Java.** Comprueba la ruta del ejecutable y el directorio de trabajo. [Node.js devuelve el mismo código si falta cualquiera de los dos](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options). Si el ejecutable ya no existe, vuelve a la selección automática en esa instancia.
- **`EPERM: operation not permitted, rename` al sustituir `ucrtbase.dll`.** Pide guardar la partida y cerrar las otras instancias que usen el archivo. Si persiste, revisa los permisos de la carpeta. [Node.js #29481](https://github.com/nodejs/node/issues/29481) reproduce el fallo de renombrado en Windows. El [caso de CurseForge](https://www.reddit.com/r/Minecraft/comments/17whvnb/trying_to_open_minecraft_on_my_curseforge/) muestra un archivo en uso al borrar un registro.

En [windows-file-holders.ts](./windows-file-holders.ts), [`RmGetList`](https://learn.microsoft.com/en-us/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist) indica qué programas usan el archivo cuando se consulta. Tenerlo abierto no demuestra que impidieran la operación. Si la consulta falla o no devuelve nombres, se desconoce el responsable.

Para atribuir un bloqueo a una política, exige la ruta exacta del archivo afectado y un evento posterior al inicio del intento, de los últimos 15 segundos. Solo cuentan [Defender 1121 o 1123](https://learn.microsoft.com/en-us/defender-endpoint/attack-surface-reduction-windows-events) y [AppLocker 8004](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/app-control-for-business/applocker/using-event-viewer-with-applocker). Descarta eventos de auditoría y coincidencias por nombre de proceso.

## Descargas

- **`Network inactivity timeout after … ms` durante una descarga.** El plazo mide el tiempo sin recibir datos. Cuando el núcleo agota sus intentos, Battly conserva los archivos verificados, da prioridad a los pendientes y vuelve a intentar la descarga con un máximo de cuatro transferencias simultáneas y al menos 30 segundos de margen por inactividad. Si la red sigue fallando, la pausa entre tandas aumenta hasta 30 segundos. Puedes cancelar en cualquier momento. El [caso de Feed the Beast](https://www.reddit.com/r/feedthebeast/comments/ch0q2d/help_cant_download_mc_1144_nor_any_version/) agotó el plazo al conectar. Un `Timed out` aislado no distingue esas fases.
- **Archivo en uso.** Con el núcleo que expone la operación de reemplazo, Battly conserva la copia temporal verificada mientras espera a que se libere el archivo. Si el sistema sigue denegando el acceso sin identificar ningún programa que lo tenga abierto, Battly muestra el diagnóstico de permisos.
- **`checksum mismatch`, `hash mismatch` o `integrity check failed` en una descarga del juego.** Repite la descarga y comprueba si la red exige iniciar sesión. Mantén la verificación. Si siempre falla la misma biblioteca, revisa el perfil y la versión base. [MCL-12570](https://bugs.mojang.com/browse/MCL-12570) documenta bibliotecas duplicadas por herencia.

## Compatibilidad y memoria de Java

- **[LaunchWrapper antiguo](https://github.com/Mojang/LegacyLauncher/issues/20).** Si `ClassCastException` menciona `AppClassLoader` y `java.net.URLClassLoader` y la traza pasa por `net.minecraft.launchwrapper.Launch`, selecciona Java 8 solo para esa instancia.
- **[Forge y los módulos de Java](https://forums.minecraftforge.net/topic/150718-1164-forge-server-not-starting/).** Busca `IllegalAccessError` en `cpw.mods.modlauncher.SecureJarHandler` al acceder a `sun.security.util.ManifestEntryVerifier`, con `does not export sun.security.util`. Actualiza Forge para la misma versión de Minecraft y elige una versión de Java compatible. Java 11 funcionó en el servidor del hilo con Forge 1.16.4.
- **[Límite de memoria externo](https://forums.minecraftforge.net/topic/42626-forge-crashes-due-to-memory/).** Comprueba si `Picked up _JAVA_OPTIONS` incluye `-Xmx` o `-Xms` y coincide con un error de memoria como `OutOfMemoryError: Java heap space`. La línea de entorno aislada es informativa. Revisa solo esos límites y reinicia Battly si cambian. Omite el resto de la variable en el informe.

## Bibliotecas nativas y gráficos

- **[Biblioteca de Linux en una unidad con `noexec`](https://bugs.mojang.com/browse/MCL/issues/MCL-11562).** Ante `UnsatisfiedLinkError` con una biblioteca `.so` y `failed to map segment from shared object`, comprueba si el punto de montaje permite ejecutar archivos. Si la biblioteca está en una carpeta temporal con `noexec`, usa una carpeta temporal privada en una unidad que permita ejecutar archivos.
- **[Pantalla X11 inaccesible](https://github.com/modrinth/code/issues/5715).** Si `Failed to initialize GLFW` incluye `X11: The DISPLAY environment variable is missing`, abre Battly desde la sesión gráfica y comprueba su acceso a X11 o XWayland. [El empaquetado también puede influir](https://github.com/modrinth/code/issues/5822).
- **Vulkan y OpenGL.** Si tras `Failed to locate library: vulkan-1.dll` aparece `Using graphics backend OpenGL`, el juego ha continuado, como en [este ejemplo público](https://mclo.gs/wDLnM9h). [Minecraft 26.4](https://www.minecraft.net/es-es/article/minecraft-java-edition-26-4) admite OpenGL cuando falta soporte para Vulkan 1.2. Si el fallo de Vulkan detiene el arranque, actualiza el controlador desde la web del fabricante o prueba OpenGL si la versión lo permite. Evita descargar DLL sueltas.
