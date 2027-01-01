# Formaciones de salida

Una formación dice **dónde empiezan tus bots y hacia dónde miran**. En cuanto empieza la batalla deciden ellos: no hay rutas ni órdenes.

## Crear una

1. «Mapas» → «Formaciones de salida» → «Nueva formación».
2. Ponle nombre, di cuántos bots son y elige **Línea**, **Columna** o **Cuña**. Ya tienes una formación válida.
3. Si quieres, retócala. Arriba está siempre el rival.

| Para… | Con ratón o dedo | Con teclado |
|---|---|---|
| Mover un puesto | Arrástralo | Flechas (con Mayúsculas, más despacio) |
| Girar el chasis | Arrastra el punto blanco | Q y E |
| Girar la torreta | Arrastra el punto naranja | Z y C |

También puedes escribir los números debajo del dibujo.

## Genérica o de un mapa

- **Cualquiera:** vale para todos los mapas, también para uno secreto. Es lo normal.
- **Un mapa concreto:** ves sus muros mientras colocas los puestos. Sólo se usa en ese mapa.

## Errores y avisos

- **Error:** dos puestos chocan o uno se sale de la zona de salida (12 metros alrededor del centro). Hay que arreglarlo para guardar.
- **Aviso:** se puede guardar, pero el servidor moverá ese puesto al salir.

«Chasis para comprobar» usa el tamaño real de cada chasis. No se guarda: tu formación vale con cualquiera.

## Qué pasa si no cabe

El servidor la adapta al mapa justo antes de empezar, siempre de la misma manera:

1. Si el puesto cabe, el bot sale ahí.
2. Si no, en el hueco válido más cercano.
3. Si no hay ninguno, en una salida normal del mapa.

En mapas cortos la zona es más pequeña, para que nadie empiece encima del rival.

## Copiar, exportar e importar

Cada formación tiene «Duplicar», «Exportar» (un fichero `.json`) e «Importar» lo lee de vuelta. De momento se guardan en tu navegador.
