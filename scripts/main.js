import * as THREE from "https://unpkg.com/three@0.128.0/build/three.module.js";
import * as CANNON from "https://unpkg.com/cannon-es@0.19.0/dist/cannon-es.js";

const MODULE_ID = "daus";
const SOCKET_NAME = `module.${MODULE_ID}`;
const DEBUG = true;

function debugLog(...args) {
    if (DEBUG) console.log(`[${MODULE_ID}]`, ...args);
}

class Dice3DManager {
    constructor() {
        this.scene = null;
        this.camera = null;
        this.renderer = null;
        this.canvasContainer = null;

        this.tiradasActivas = [];

        // Contador de tiradas, usado para rotar cíclicamente la zona de la
        // mesa donde se agrupa cada tirada nueva (evita que todas caigan
        // siempre en el mismo sitio y se mezclen entre sí).
        this._contadorTiradas = 0;
        this.ZONAS_MESA = [
            { nombre: "abajo-derecha", x: 10, z: 6.5 },
            { nombre: "arriba-izquierda", x: -10, z: -6.5 },
            { nombre: "abajo-izquierda", x: -10, z: 6.5 },
            { nombre: "arriba-derecha", x: 10, z: -6.5 },
            { nombre: "centro", x: 0, z: 0 }
        ];

        // Mundo físico (cannon-es) para la animación de caída.
        this.mundoFisico = null;
        this.dadosEnCaida = new Map(); // diceId -> { mesh, body, asentado, esLocal }
        this.UMBRAL_VELOCIDAD_ASENTADO = 0.15;
        this.UMBRAL_ANGULAR_ASENTADO = 0.15;

        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();
        this.dadoSeleccionado = null;
        this.planoArrastre = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        this.interseccionPlano = new THREE.Vector3();

        this._boundResize = this.onResize.bind(this);
        this._boundMouseDown = this.onMouseDown.bind(this);
        this._boundMouseMove = this.onMouseMove.bind(this);
        this._boundMouseUp = this.onMouseUp.bind(this);
        this._boundKeyDown = this.onKeyDown.bind(this);

        this.init();
    }

    init() {
        this.crearContenedor();
        this.crearWidgetColor();
        this.crearEscena();
        this.crearMundoFisico();
        this.registrarEventos();
        this.animate();
        debugLog("Dice3DManager inicializado");
    }

    crearMundoFisico() {
        this.mundoFisico = new CANNON.World({
            gravity: new CANNON.Vec3(0, -55, 0)
        });
        this.mundoFisico.broadphase = new CANNON.SAPBroadphase(this.mundoFisico);
        this.mundoFisico.allowSleep = false;

        const materialSuelo = new CANNON.Material("suelo");
        const materialDado = new CANNON.Material("dado");

        // Fricción y restitución (bote) entre dado y suelo, y entre dados entre sí.
        this.mundoFisico.addContactMaterial(new CANNON.ContactMaterial(
            materialSuelo, materialDado,
            { friction: 0.4, restitution: 0.35 }
        ));
        this.mundoFisico.addContactMaterial(new CANNON.ContactMaterial(
            materialDado, materialDado,
            { friction: 0.3, restitution: 0.4 }
        ));

        this.materialFisicoSuelo = materialSuelo;
        this.materialFisicoDado = materialDado;

        const cuerpoSuelo = new CANNON.Body({
            type: CANNON.Body.STATIC,
            shape: new CANNON.Plane(),
            material: materialSuelo
        });
        cuerpoSuelo.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
        cuerpoSuelo.position.set(0, 0, 0);
        this.mundoFisico.addBody(cuerpoSuelo);

        // Material de los bordes invisibles: poco rebote para que los dados
        // no se disparen de vuelta hacia el centro al tocar un borde.
        this.materialFisicoMuro = new CANNON.Material("muro");
        this.mundoFisico.addContactMaterial(new CANNON.ContactMaterial(
            this.materialFisicoMuro, materialDado,
            { friction: 0.6, restitution: 0.1 }
        ));

        this.crearMurosVisibles();
    }

    // Límites de la zona visible sobre el suelo (y=0) según el FOV y la
    // proporción de pantalla actual. El margen deja sitio para que un dado de
    // 2x2x2 (diagonal ~3.5) no se corte nunca por el borde de la pantalla.
    MARGEN_BORDE = 1.8;

    obtenerLimitesVisibles() {
        const halfZ = this.ALTURA_VISTA / 2;
        const aspect = this.camera?.aspect ?? (window.innerWidth / window.innerHeight);
        const halfX = Math.max(4, halfZ * aspect);
        const margen = this.MARGEN_BORDE;
        return {
            minX: -halfX + margen,
            maxX: halfX - margen,
            minZ: -halfZ + margen,
            maxZ: halfZ - margen
        };
    }

    limitarPuntoALaMesa(x, z, margenInterno = 0) {
        const lim = this.obtenerLimitesVisibles();
        return {
            x: THREE.MathUtils.clamp(x, lim.minX + margenInterno, lim.maxX - margenInterno),
            z: THREE.MathUtils.clamp(z, lim.minZ + margenInterno, lim.maxZ - margenInterno)
        };
    }

    // Cuatro planos estáticos invisibles en los bordes de la zona visible:
    //impiden que los dados se salgan de pantalla al caer, botar o rodar.
    crearMurosVisibles() {
        if (this.cuerposMuros?.length) {
            this.cuerposMuros.forEach(c => this.mundoFisico.removeBody(c));
        }
        this.cuerposMuros = [];

        const lim = this.obtenerLimitesVisibles();
        const muro = (x, z, rotY) => {
            const cuerpo = new CANNON.Body({
                type: CANNON.Body.STATIC,
                shape: new CANNON.Plane(),
                material: this.materialFisicoMuro
            });
            // El plano de cannon-es tiene normal +Z; giramos alrededor de Y
            // para que cada muro empuje hacia el interior de la mesa.
            cuerpo.quaternion.setFromEuler(0, rotY, 0);
            cuerpo.position.set(x, 0, z);
            this.mundoFisico.addBody(cuerpo);
            this.cuerposMuros.push(cuerpo);
        };

        muro(0, lim.minZ, 0);            // borde -Z, normal +Z
        muro(0, lim.maxZ, Math.PI);      // borde +Z, normal -Z
        muro(lim.minX, 0, Math.PI / 2);  // borde -X, normal +X
        muro(lim.maxX, 0, -Math.PI / 2); // borde +X, normal -X

        return lim;
    }

    crearContenedor() {
        let canvasContainer = document.getElementById("daus-3d-canvas-container");

        if (!canvasContainer) {
            canvasContainer = document.createElement("div");
            canvasContainer.id = "daus-3d-canvas-container";
            canvasContainer.style.position = "fixed";
            canvasContainer.style.inset = "0";
            canvasContainer.style.pointerEvents = "none";
            // z-index elevado para asegurar que quede por encima de la UI de Foundry
            // (el chat, sidebar, etc. suelen rondar 70-100; usamos un valor más alto)
            canvasContainer.style.zIndex = "9999";
            document.body.appendChild(canvasContainer);
        } else {
            canvasContainer.innerHTML = "";
        }

        this.canvasContainer = canvasContainer;
    }

    // Altura (en unidades del mundo) visible de la mesa a nivel del suelo.
    ALTURA_VISTA = 25;

    crearEscena() {
        this.scene = new THREE.Scene();

        // Cámara perspectiva centrada, igual que Dice So Nice: eje óptico
        // perfectamente vertical sobre el centro de la mesa (0, 0, 0) y FOV
        // reducido (20°). El punto de fuga queda en el centro de la pantalla,
        // así no hay sesgo hacia arriba y la perspectiva es muy suave: los
        // dados en el suelo mantienen el mismo tamaño en toda la mesa y solo
        // crecen ligeramente mientras caen desde el aire.
        const FOV = 20;
        const alturaCamara = (this.ALTURA_VISTA / 2) / Math.tan(THREE.MathUtils.degToRad(FOV / 2));

        this.camera = new THREE.PerspectiveCamera(
            FOV,
            window.innerWidth / window.innerHeight,
            0.1,
            alturaCamara * 2
        );
        this.camera.up.set(0, 0, -1); // "arriba" en pantalla = -Z (vista vertical no ambigua)
        this.camera.position.set(0, alturaCamara, 0);
        this.camera.lookAt(0, 0, 0);

        this.renderer = new THREE.WebGLRenderer({
            alpha: true,
            antialias: true
        });

        this.renderer.setSize(window.innerWidth, window.innerHeight);
        this.renderer.setPixelRatio(window.devicePixelRatio || 1);
        this.renderer.domElement.style.pointerEvents = "none";
        this.renderer.domElement.style.display = "block";

        this.canvasContainer.appendChild(this.renderer.domElement);

        // Iluminación tipo "estudio de producto": ambiental suave de base,
        // luz principal (key light) que da volumen, y luz de relleno (fill light)
        // tenue desde el lado opuesto para suavizar sombras sin aplanar la escena.
        const ambientLight = new THREE.AmbientLight(0xffffff, 0.55);
        this.scene.add(ambientLight);

        const keyLight = new THREE.DirectionalLight(0xffffff, 0.85);
        keyLight.position.set(10, 30, 15);
        this.scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0xddeeff, 0.3);
        fillLight.position.set(-12, 18, -10);
        this.scene.add(fillLight);
    }

    registrarEventos() {
        window.addEventListener("resize", this._boundResize);

        // IMPORTANTE: PIXI (el motor de canvas de Foundry) escucha eventos
        // "pointer*" (pointerdown/pointermove/pointerup), no "mouse*". El
        // navegador dispara primero los eventos pointer y DESPUÉS, por
        // compatibilidad, los mouse equivalentes. Si solo escuchamos mouse*,
        // PIXI ya habrá procesado el pointer* (iniciando drag de token,
        // medición de regla, etc.) antes de que nuestro código se ejecute,
        // sin importar fases de captura. Por eso escuchamos pointer* en
        // captura: así nos garantizamos ir SIEMPRE antes que PIXI.
        window.addEventListener("pointerdown", this._boundMouseDown, { capture: true });
        window.addEventListener("pointermove", this._boundMouseMove, { capture: true });
        window.addEventListener("pointerup", this._boundMouseUp, { capture: true });

        // Mantenemos también mouse* como respaldo (algunos navegadores o
        // dispositivos antiguos podrían no disparar pointer events).
        window.addEventListener("mousedown", this._boundMouseDown, { capture: true });
        window.addEventListener("mousemove", this._boundMouseMove, { capture: true });
        window.addEventListener("mouseup", this._boundMouseUp, { capture: true });

        window.addEventListener("keydown", this._boundKeyDown);
    }

    onResize() {
        if (!this.camera || !this.renderer) return;

        this.camera.aspect = window.innerWidth / window.innerHeight;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(window.innerWidth, window.innerHeight);

        // Al cambiar el tamaño de la ventana cambian los límites visibles:
        // recolocamos los muros físicos y mantenemos los dados dentro.
        if (this.mundoFisico) this.crearMurosVisibles();
        for (const tirada of this.tiradasActivas) {
            for (const dado of tirada.diceMeshes) {
                const punto = this.limitarPuntoALaMesa(dado.position.x, dado.position.z);
                dado.position.x = punto.x;
                dado.position.z = punto.z;
            }
        }
    }

    onKeyDown(event) {
        if ((event.key === "x" || event.key === "X") && game.user?.isGM) {
            debugLog("GM limpia la mesa");
            this.limpiarPantalla();
            game.socket.emit(SOCKET_NAME, { action: "clear" });
        }
    }

    onMouseDown(event) {
        if (!this.camera || !this.renderer) return;

        const todosLosDados = this.tiradasActivas.flatMap(t => t.diceMeshes);
        if (!todosLosDados.length) return;

        this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;

        this.raycaster.setFromCamera(this.mouse, this.camera);
        const intersecciones = this.raycaster.intersectObjects(todosLosDados, false);

        if (!intersecciones.length) return;

        const dadoClicado = intersecciones[0].object;
        const tiradaPerteneciente = this.tiradasActivas.find(t =>
            t.diceMeshes.includes(dadoClicado)
        );

        if (!tiradaPerteneciente) return;

        // No se puede arrastrar un dado que todavía está cayendo (controlado por física).
        const infoCaida = this.dadosEnCaida.get(dadoClicado.userData?.diceId);
        if (infoCaida && !infoCaida.asentado) {
            debugLog("Intento de mover dado que aún está cayendo, bloqueado");
            return;
        }

        const miId = String(game.user?.id ?? "");
        const idPropietario = String(tiradaPerteneciente.propietarioId ?? "");
        const esDueno = miId === idPropietario;
        const esGM = !!game.user?.isGM;

        if (esDueno || esGM) {
            // Evitamos que el evento llegue al canvas de Foundry debajo:
            // sin esto, Foundry interpreta el mismo clic como selección de
            // token, medición de regla, etc. mientras arrastramos un dado.
            event.stopImmediatePropagation();
            event.preventDefault();

            // Si el dado todavía estaba terminando alguna animación, la
            // cancelamos para que no pelee con el arrastre.
            dadoClicado.userData._animacionId = (dadoClicado.userData._animacionId ?? 0) + 1;

            // Fijamos al agarrar el dado la orientación derecha de la cara que
            // ha quedado mirando hacia arriba tras la caída. Así el giro del
            // arrastre es estable y no cambia el número visible.
            dadoClicado.userData._orientacionDrag = this.orientacionRecta(dadoClicado);

            this.dadoSeleccionado = dadoClicado;
            this.canvasContainer.style.pointerEvents = "auto";
            this.renderer.domElement.style.pointerEvents = "auto";
            this.canvasContainer.classList.add("interactivo");

            debugLog("Dado seleccionado", { miId, idPropietario, esGM });
        } else {
            debugLog("Intento de mover dado ajeno bloqueado");
        }
    }

    onMouseMove(event) {
        if (!this.dadoSeleccionado || !this.camera) return;

        // Mientras arrastramos un dado, ningún movimiento de ratón debe
        // llegar a Foundry (evita medición de reglas, hover de tokens, etc.).
        event.stopImmediatePropagation();
        event.preventDefault();

        this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;

        this.raycaster.setFromCamera(this.mouse, this.camera);

        if (this.raycaster.ray.intersectPlane(this.planoArrastre, this.interseccionPlano)) {
            const dado = this.dadoSeleccionado;
            // Tampoco al arrastrar se permite sacar el dado de la pantalla.
            const punto = this.limitarPuntoALaMesa(this.interseccionPlano.x, this.interseccionPlano.z);
            const deltaX = punto.x - dado.position.x;
            const deltaZ = punto.z - dado.position.z;
            dado.position.x = punto.x;
            dado.position.z = punto.z;

            // Al arrastrarlo, el dado rota en la dirección del movimiento (como
            // si rodara sobre la mesa) y se va reorientando para que el número
            // de la cara que ha quedado arriba se mantenga derecho y legible.
            const distancia = Math.hypot(deltaX, deltaZ);
            if (distancia > 0.0001) {
                const eje = new THREE.Vector3(deltaZ, 0, -deltaX).normalize();
                const angulo = Math.min(distancia * 0.45, 0.5);
                const giro = new THREE.Quaternion().setFromAxisAngle(eje, angulo);
                dado.quaternion.premultiply(giro);
                dado.quaternion.slerp(dado.userData._orientacionDrag ?? this.orientacionRecta(dado), 0.25);
            }

            this.emitirMovimientoConThrottle(dado);
        }
    }

    // Limita la frecuencia de envío de la posición y rotación a la red (evita
    // saturar el socket si el ratón se mueve más rápido de lo necesario).
    emitirMovimientoConThrottle(mesh) {
        const ahora = performance.now();
        const intervaloMinimoMs = 50; // ~20 actualizaciones por segundo

        if (this._ultimoEnvioMovimiento && (ahora - this._ultimoEnvioMovimiento) < intervaloMinimoMs) {
            return;
        }
        this._ultimoEnvioMovimiento = ahora;

        const diceId = mesh.userData?.diceId;
        if (!diceId) return;

        game.socket.emit(SOCKET_NAME, {
            action: "move",
            diceId,
            x: mesh.position.x,
            z: mesh.position.z,
            qx: mesh.quaternion.x,
            qy: mesh.quaternion.y,
            qz: mesh.quaternion.z,
            qw: mesh.quaternion.w
        });
    }

    // Busca un mesh de dado por su ID en todas las tiradas activas.
    buscarDadoPorId(diceId) {
        for (const tirada of this.tiradasActivas) {
            const encontrado = tirada.diceMeshes.find(m => m.userData?.diceId === diceId);
            if (encontrado) return encontrado;
        }
        return null;
    }

    // Aplica una posición y rotación recibidas por red a un dado local
    // (sin volver a emitir).
    aplicarMovimientoRemoto(diceId, x, z, qx, qy, qz, qw) {
        const mesh = this.buscarDadoPorId(diceId);
        if (!mesh) {
            debugLog("aplicarMovimientoRemoto: dado no encontrado", diceId);
            return;
        }
        mesh.position.x = x;
        mesh.position.z = z;
        if (qx != null && qy != null && qz != null && qw != null) {
            mesh.quaternion.set(qx, qy, qz, qw);
        }
    }

    // Al soltar el dado, aplica la posición y la rotación derecha calculadas
    // por el cliente que lo ha arrastrado (así coinciden en todas las pantallas).
    aplicarFinMovimientoRemoto(diceId, x, z, qx, qy, qz, qw) {
        const mesh = this.buscarDadoPorId(diceId);
        if (!mesh) return;
        if (x != null && z != null) {
            mesh.position.x = x;
            mesh.position.z = z;
        }
        const rotacionFinal = (qx != null && qy != null && qz != null && qw != null)
            ? new THREE.Quaternion(qx, qy, qz, qw)
            : this.orientacionRecta(mesh);
        this.animarHaciaQuaternion(mesh, rotacionFinal, 300);
    }

    onMouseUp(event) {
        if (!this.dadoSeleccionado) return;

        // Igual que en mousedown/mousemove: el soltar tampoco debe llegar
        // a Foundry mientras estábamos arrastrando un dado.
        event?.stopImmediatePropagation();
        event?.preventDefault();

        // Envío final garantizado (sin throttle) para asegurar que la
        // posición y orientación exactas de soltado llegan al resto de clientes.
        const dado = this.dadoSeleccionado;
        const diceId = dado.userData?.diceId;
        if (diceId) {
            const rotacionFinal = dado.userData._orientacionDrag ?? this.orientacionRecta(dado);
            this.animarHaciaQuaternion(dado, rotacionFinal, 300);
            game.socket.emit(SOCKET_NAME, {
                action: "moveEnd",
                diceId,
                x: dado.position.x,
                z: dado.position.z,
                qx: rotacionFinal.x,
                qy: rotacionFinal.y,
                qz: rotacionFinal.z,
                qw: rotacionFinal.w
            });
        }

        this.dadoSeleccionado = null;
        this.canvasContainer.style.pointerEvents = "none";
        this.renderer.domElement.style.pointerEvents = "none";
        this.canvasContainer.classList.remove("interactivo");
    }

    // Paleta curada de tonos "tierra/joya": cada entrada es [matiz, saturación%, luminosidad%].
    // Elegidos a mano para que todos resulten elegantes y con buen contraste.
    // "negro" y "blanco" son acromáticos (s: 0) y usan número del color opuesto.
    PALETA_COLORES_DADOS = [
        { nombre: "granate", h: 350, s: 65, l: 35 },
        { nombre: "esmeralda", h: 152, s: 55, l: 32 },
        { nombre: "zafiro", h: 215, s: 60, l: 38 },
        { nombre: "ámbar", h: 38, s: 75, l: 50 },
        { nombre: "amatista", h: 270, s: 45, l: 40 },
        { nombre: "topacio", h: 28, s: 65, l: 42 },
        { nombre: "turquesa", h: 178, s: 50, l: 38 },
        { nombre: "borgoña", h: 340, s: 55, l: 28 },
        { nombre: "oliva", h: 80, s: 40, l: 35 },
        { nombre: "cobalto", h: 225, s: 55, l: 45 },
        { nombre: "negro", h: 0, s: 0, l: 12 },
        { nombre: "blanco", h: 0, s: 0, l: 92 }
    ];

    // Elige un color "a la baraja": recorre toda la paleta en orden aleatorio
    // sin repetir ninguno, y solo cuando se agota, se vuelve a barajar entera
    // y se empieza de nuevo. Así no hay repeticiones hasta haber visto todos.
    generarColorAleatorioConContraste() {
        if (!this._barajaColores || !this._barajaColores.length) {
            this._barajaColores = this.barajarArray(this.PALETA_COLORES_DADOS);
            debugLog("Baraja de colores reiniciada", this._barajaColores.map(c => c.nombre));
        }

        const elegido = this._barajaColores.pop();

        const colorFondo = this.hslAHexInt(elegido.h, elegido.s, elegido.l);
        const colorNumero = this.elegirColorNumeroPorContraste(colorFondo);

        return { colorFondo, colorNumero };
    }

    // Devuelve una copia barajada (Fisher-Yates) del array dado, sin mutar el original.
    barajarArray(array) {
        const copia = [...array];
        for (let i = copia.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [copia[i], copia[j]] = [copia[j], copia[i]];
        }
        return copia;
    }

    // Calcula el brillo percibido REAL de un color (luminancia relativa a partir
    // del RGB final), en vez de usar la L de HSL, que no refleja bien el brillo
    // percibido en colores cálidos como amarillos/ámbares. Devuelve negro o
    // blanco, el que dé mejor contraste real sobre ese color de fondo.
    UMBRAL_LUMINANCIA_CONTRASTE = 0.52;

    elegirColorNumeroPorContraste(colorHexInt) {
        const r = (colorHexInt >> 16) & 0xff;
        const g = (colorHexInt >> 8) & 0xff;
        const b = colorHexInt & 0xff;

        // Luminancia relativa (fórmula estándar WCAG, simplificada sin gamma-corrección
        // exacta, suficiente para decidir negro vs blanco con buen criterio).
        const luminanciaPercibida = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

        return luminanciaPercibida > this.UMBRAL_LUMINANCIA_CONTRASTE ? 0x111111 : 0xf5f5f5;
    }

    // Tinta del ornamento según la claridad del cuerpo del dado: oscura si el
    // dado es claro, clara si el dado es oscuro (independiente del número).
    elegirColorOrnamentoPorFondo(colorFondoCSS) {
        const hex = String(colorFondoCSS).replace(/^#/, "");
        const valor = parseInt(hex, 16);
        if (!Number.isFinite(valor)) return "#111111";
        const r = (valor >> 16) & 0xff;
        const g = (valor >> 8) & 0xff;
        const b = valor & 0xff;
        const luminancia = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        return luminancia > this.UMBRAL_LUMINANCIA_CONTRASTE ? "#080808" : "#faf6ec";
    }

    // Convierte HSL (grados, %, %) a un entero 0xRRGGBB, formato usado en el resto del código.
    hslAHexInt(h, s, l) {
        s /= 100;
        l /= 100;

        const c = (1 - Math.abs(2 * l - 1)) * s;
        const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
        const m = l - c / 2;

        let r = 0, g = 0, b = 0;

        if (h < 60) { r = c; g = x; b = 0; }
        else if (h < 120) { r = x; g = c; b = 0; }
        else if (h < 180) { r = 0; g = c; b = x; }
        else if (h < 240) { r = 0; g = x; b = c; }
        else if (h < 300) { r = x; g = 0; b = c; }
        else { r = c; g = 0; b = x; }

        const rInt = Math.round((r + m) * 255);
        const gInt = Math.round((g + m) * 255);
        const bInt = Math.round((b + m) * 255);

        return (rInt << 16) | (gInt << 8) | bInt;
    }

    // Normaliza un color hexadecimal (#RGB o #RRGGBB) a "#RRGGBB", o null.
    normalizarHex(valor) {
        const net = String(valor ?? "").trim().replace(/^#/, "");
        const expandido = net.length === 3 ? net.split("").map(c => c + c).join("") : net;
        return /^[0-9a-fA-F]{6}$/.test(expandido) ? `#${expandido.toLowerCase()}` : null;
    }

    // Color rápido que cada usuario elige en pantalla (guardado en un ajuste
    // oculto de ámbito "client", persistido por usuario). "" = usar el color
    // del perfil. Conserva la migración del ajuste del Master del v1.7.0.
    obtenerColorRapidConfigurado() {
        const propi = this.normalizarHex(game.settings?.get(MODULE_ID, "diceColor"));
        if (propi) return propi;
        if (game.user?.isGM && game.settings?.settings?.has?.(`${MODULE_ID}.gmDiceColor`)) {
            return this.normalizarHex(game.settings?.get(MODULE_ID, "gmDiceColor"));
        }
        return null;
    }

    // Color del perfil de Foundry del jugador o Master, sin tener en cuenta
    // el color rápido del Master. Si no tiene color, se deriva uno estable de su ID.
    obtenerColorPerfil(propietarioId) {
        const usuario = game.users?.get(propietarioId);
        const colorBruto = usuario?.color;

        if (colorBruto) {
            const hex = String(colorBruto).replace(/^#/, "");
            const expandido = hex.length === 3 ? hex.split("").map(c => c + c).join("") : hex;
            const colorFondo = parseInt(expandido, 16);
            if (Number.isFinite(colorFondo)) {
                return {
                    colorFondo,
                    colorNumero: this.elegirColorNumeroPorContraste(colorFondo)
                };
            }
        }

        let hash = 0;
        for (const carácter of String(propietarioId ?? "")) {
            hash = (hash * 31 + carácter.charCodeAt(0)) >>> 0;
        }
        const elegido = this.PALETA_COLORES_DADOS[hash % this.PALETA_COLORES_DADOS.length];
        const colorFondo = this.hslAHexInt(elegido.h, elegido.s, elegido.l);
        return {
            colorFondo,
            colorNumero: this.elegirColorNumeroPorContraste(colorFondo)
        };
    }

    // Color de las tiradas de un usuario: el color rápido que haya elegido en
    // este cliente, o en su defecto el color de su perfil en Foundry.
    obtenerColorPorUsuario(propietarioId) {
        if (String(propietarioId) === String(game.user?.id)) {
            const hexRapid = this.obtenerColorRapidConfigurado();
            if (hexRapid) {
                const colorFondo = parseInt(hexRapid.slice(1), 16);
                return {
                    colorFondo,
                    colorNumero: this.elegirColorNumeroPorContraste(colorFondo)
                };
            }
        }

        return this.obtenerColorPerfil(propietarioId);
    }

    // Icona flotant visible per a tothom (Master i jugadors): obre una paleta
    // compacta per canviar el color dels propis daus en dos clics, sense obrir
    // Configuració. Cada usuari desa la seva elecció de manera independent.
    crearWidgetColor() {
        document.getElementById("daus-color-widget")?.remove();
        document.getElementById("daus-gm-color-widget")?.remove();

        const swatches = this.PALETA_COLORES_DADOS.map(c => {
            const hex = `#${this.hslAHexInt(c.h, c.s, c.l).toString(16).padStart(6, "0")}`;
            const numero = this.elegirColorNumeroPorContraste(parseInt(hex.slice(1), 16));
            const cssNumero = `#${numero.toString(16).padStart(6, "0")}`;
            return `<button type="button" class="daus-swatch" data-color="${hex}" title="${c.nombre}" style="background:${hex};color:${cssNumero}">6</button>`;
        }).join("");

        const widget = document.createElement("div");
        widget.id = "daus-color-widget";
        widget.className = "daus-color-widget";
        widget.innerHTML = `
            <button type="button" class="daus-color-boto" title="Color ràpid dels teus daus" aria-label="Color ràpid dels teus daus">
                <span class="daus-color-mostra" id="daus-color-mostra">6</span>
                <i class="fas fa-palette"></i>
            </button>
            <div class="daus-color-panell" id="daus-color-panell" hidden>
                <div class="daus-color-titol">Color dels teus daus</div>
                <div class="daus-color-grella">
                    <button type="button" class="daus-swatch daus-swatch-perfil" data-color="" title="Color del perfil de Foundry">★</button>
                    ${swatches}
                </div>
                <div class="daus-color-peus">
                    <label title="Color personalitzat">Altre <input type="color" id="daus-color-custom"></label>
                    <button type="button" id="daus-color-tancar" title="Tancar">✕</button>
                </div>
            </div>
        `;
        document.body.appendChild(widget);

        const boto = widget.querySelector(".daus-color-boto");
        const panell = widget.querySelector("#daus-color-panell");
        const custom = widget.querySelector("#daus-color-custom");

        boto.addEventListener("click", (event) => {
            event.stopPropagation();
            panell.hidden = !panell.hidden;
            if (!panell.hidden) this.actualitzarWidgetColor();
        });

        // Impideix que els clics del widget arribin al llenç de Foundry.
        for (const tipus of ["pointerdown", "mousedown", "click"]) {
            widget.addEventListener(tipus, event => event.stopPropagation());
        }

        panell.addEventListener("click", (event) => {
            const swatch = event.target.closest(".daus-swatch");
            if (swatch) {
                this.canviarColorRapid(swatch.dataset.color || "");
                panell.hidden = true;
            } else if (event.target.closest("#daus-color-tancar")) {
                panell.hidden = true;
            }
        });

        custom.addEventListener("input", () => this.canviarColorRapid(custom.value));
        document.addEventListener("click", () => { panell.hidden = true; });

        this.actualitzarWidgetColor();
    }

    actualitzarWidgetColor() {
        const mostra = document.getElementById("daus-color-mostra");
        if (!mostra) return;
        const { colorFondo, colorNumero } = this.obtenerColorPorUsuario(game.user?.id);
        mostra.style.backgroundColor = `#${colorFondo.toString(16).padStart(6, "0")}`;
        mostra.style.color = `#${colorNumero.toString(16).padStart(6, "0")}`;

        const custom = document.getElementById("daus-color-custom");
        if (custom) custom.value = `#${colorFondo.toString(16).padStart(6, "0")}`;
    }

    async canviarColorRapid(color) {
        const valor = color ? this.normalizarHex(color) : "";
        if (color && !valor) return;

        await game.settings.set(MODULE_ID, "diceColor", valor);
        if (game.user?.isGM && game.settings?.settings?.has?.(`${MODULE_ID}.gmDiceColor`)) {
            await game.settings.set(MODULE_ID, "gmDiceColor", valor);
        }
        this.actualitzarWidgetColor();
        this.aplicarColorDadosDelPropietari(game.user.id);
        game.socket.emit(SOCKET_NAME, {
            action: "userColor",
            userId: game.user.id,
            color: valor
        });
    }

    // Recoloreja els daus ja presents a la taula d'un propietari, regenerant
    // les 6 textures amb el color i contrast nous. "color" pot ser un #RRGGBB,
    // "" (color del perfil) o undefined (resoldre per a aquest client).
    aplicarColorDadosDelPropietari(propietarioId, color = undefined) {
        let colorFondo, colorNumero;
        const valid = color === undefined ? undefined : this.normalizarHex(color);
        if (valid) {
            colorFondo = parseInt(valid.slice(1), 16);
            colorNumero = this.elegirColorNumeroPorContraste(colorFondo);
        } else if (color === "") {
            ({ colorFondo, colorNumero } = this.obtenerColorPerfil(propietarioId));
        } else {
            ({ colorFondo, colorNumero } = this.obtenerColorPorUsuario(propietarioId));
        }

        const cssFondo = `#${colorFondo.toString(16).padStart(6, "0")}`;
        const cssNumero = `#${colorNumero.toString(16).padStart(6, "0")}`;

        for (const tirada of this.tiradasActivas) {
            if (String(tirada.propietarioId) !== String(propietarioId)) continue;
            tirada.color = colorFondo;
            for (const mesh of tirada.diceMeshes) {
                const config = mesh.userData.configuracionCaras ?? [4, 3, 1, 6, 5, 2];
                const resultado = mesh.userData.resultadoFinal;
                mesh.material.forEach((mat, i) => {
                    const textura = this.generarTexturaNumero(
                        config[i], cssFondo,
                        this.rotacionCompensacionPorCara(resultado, i),
                        cssNumero
                    );
                    mat.map?.dispose();
                    mat.map = textura;
                    mat.needsUpdate = true;
                });
            }
        }
    }

    procesarNuevaTirada(resultados, propietarioId, desvioX = null, desvioZ = null, idsDados = null, esLocal = true, colorFondo = null, colorNumero = null, anguloLanzamiento = null) {
        if (!Array.isArray(resultados) || !resultados.length) {
            debugLog("procesarNuevaTirada recibió resultados vacíos");
            return { desvioGrupoX: 0, desvioGrupoZ: 0, idsDados: [], colorFondo: 0, colorNumero: 0, anguloLanzamiento: 0 };
        }

        // Si nos pasan el color (porque venimos de un evento de red), lo
        // reutilizamos para que ambos clientes vean el mismo color y contraste.
        // Si no, usamos el color del perfil del jugador/Master en Foundry.
        let colorFinal, colorNumeroFinal;
        if (colorFondo != null && colorNumero != null) {
            colorFinal = colorFondo;
            colorNumeroFinal = colorNumero;
        } else {
            const generado = this.obtenerColorPorUsuario(propietarioId);
            colorFinal = generado.colorFondo;
            colorNumeroFinal = generado.colorNumero;
        }

        let desvioGrupoX = desvioX;
        let desvioGrupoZ = desvioZ;

        if (desvioGrupoX == null || desvioGrupoZ == null) {
            // Cliente que origina la tirada: elegimos la siguiente zona del
            // ciclo (abajo-derecha, arriba-izquierda, abajo-izquierda,
            // arriba-derecha, centro...) y añadimos variación dentro de ella.
            const zona = this.ZONAS_MESA[this._contadorTiradas % this.ZONAS_MESA.length];
            this._contadorTiradas++;

            desvioGrupoX = zona.x + ((Math.random() * 3) - 1.5);
            desvioGrupoZ = zona.z + ((Math.random() * 2.4) - 1.2);

            // En pantallas estrechas las zonas se acercan al centro para que
            // ningún dado de la tirada quede fuera de la vista.
            const centroZona = this.limitarPuntoALaMesa(desvioGrupoX, desvioGrupoZ, 3.2);
            desvioGrupoX = centroZona.x;
            desvioGrupoZ = centroZona.z;

            debugLog("Zona de tirada elegida", { zona: zona.nombre, desvioGrupoX, desvioGrupoZ });
        }

        // Ángulo (en radianes) desde el que "se lanzan" los dados de esta tirada,
        // compartido por todos los dados del grupo para que caigan en diagonal
        // de forma coherente, como si vinieran lanzados desde una misma mano.
        const anguloLanzamientoFinal = anguloLanzamiento ?? (Math.random() * Math.PI * 2);

        const nuevaTirada = {
            id: foundry.utils.randomID(),
            color: colorFinal,
            propietarioId,
            diceMeshes: []
        };

        // Si nos pasan IDs (porque venimos de un evento de socket remoto),
        // los reutilizamos para que ambos clientes referencien el mismo dado.
        // Si no, los generamos aquí (somos el cliente que origina la tirada).
        const idsFinales = [];

        resultados.forEach((valor, index) => {
            const diceId = idsDados?.[index] ?? foundry.utils.randomID();
            idsFinales.push(diceId);

            const dadoMesh = this.crearDadoD6Mesh(
                valor,
                nuevaTirada.color,
                colorNumeroFinal,
                index,
                desvioGrupoX,
                desvioGrupoZ,
                diceId,
                esLocal,
                anguloLanzamientoFinal
            );
            nuevaTirada.diceMeshes.push(dadoMesh);
        });

        this.tiradasActivas.push(nuevaTirada);

        debugLog("Nueva tirada renderizada", {
            propietarioId,
            resultados,
            desvioGrupoX,
            desvioGrupoZ,
            idsFinales,
            esLocal,
            anguloLanzamientoFinal
        });

        return {
            desvioGrupoX,
            desvioGrupoZ,
            idsDados: idsFinales,
            colorFondo: colorFinal,
            colorNumero: colorNumeroFinal,
            anguloLanzamiento: anguloLanzamientoFinal
        };
    }

    crearDadoD6Mesh(resultado, colorHex, colorNumeroHex, index, desvioGrupoX, desvioGrupoZ, diceId, esLocal, anguloLanzamiento) {
        const geometry = new THREE.BoxGeometry(2, 2, 2);
        const colorCSS = `#${colorHex.toString(16).padStart(6, "0")}`;
        const colorNumeroCSS = `#${colorNumeroHex.toString(16).padStart(6, "0")}`;
        const materialesCaras = [];
        const configuracionCaras = [4, 3, 1, 6, 5, 2];

        for (let i = 0; i < 6; i++) {
            materialesCaras.push(
                new THREE.MeshStandardMaterial({
                    map: this.generarTexturaNumero(
                        configuracionCaras[i],
                        colorCSS,
                        this.rotacionCompensacionPorCara(Number(resultado), i),
                        colorNumeroCSS
                    ),
                    roughness: 0.35,
                    metalness: 0.08
                })
            );
        }

        const cube = new THREE.Mesh(geometry, materialesCaras);
        cube.userData.diceId = diceId;
        cube.userData.resultadoFinal = Number(resultado);
        cube.userData.configuracionCaras = configuracionCaras;

        // Punto de CAÍDA: la zona elegida para esta tirada (las mismas zonas de
        // siempre) más una dispersión pequeña para que los dados no se apilen.
        // No hay ordenación ni reagrupación final: cada dado se queda tal cual
        // ha caído, donde lo deja la física.
        const dadosPorFila = 5;
        const columna = index % dadosPorFila;
        const fila = Math.floor(index / dadosPorFila);

        const localX = (columna - (dadosPorFila - 1) / 2) * 0.7;
        const localZ = fila * 0.7;

        const dispersionCaidaX = (Math.random() * 3) - 1.5;
        const dispersionCaidaZ = (Math.random() * 2.4) - 1.2;
        const caida = this.limitarPuntoALaMesa(
            desvioGrupoX + localX + dispersionCaidaX,
            desvioGrupoZ + localZ + dispersionCaidaZ
        );
        const posXCaida = caida.x;
        const posZCaida = caida.z;

        cube.userData.posXCaida = posXCaida;
        cube.userData.posZCaida = posZCaida;
        cube.userData.anguloLanzamiento = anguloLanzamiento;

        // Posición inicial: "aguas arriba" del punto de caída, en la dirección
        // opuesta al ángulo de lanzamiento, con variación individual para que
        // no todos salgan exactamente del mismo sitio. También se mantiene
        // dentro de la zona visible para no chocar con los muros al nacer.
        const distanciaOrigen = 5 + Math.random() * 2;
        const anguloIndividual = anguloLanzamiento + ((Math.random() * 0.5) - 0.25);
        cube.userData.anguloIndividual = anguloIndividual;
        const origen = this.limitarPuntoALaMesa(
            posXCaida - Math.cos(anguloIndividual) * distanciaOrigen,
            posZCaida - Math.sin(anguloIndividual) * distanciaOrigen
        );
        const origenX = origen.x;
        const origenZ = origen.z;

        const alturaInicial = 10 + Math.random() * 4;
        cube.position.set(origenX, alturaInicial, origenZ);

        // Mientras cae y al asentarse, la rotación es libre (la controla la
        // física). Solo se endereza al arrastrar el dado con el ratón.
        cube.rotation.set(
            Math.random() * Math.PI * 2,
            Math.random() * Math.PI * 2,
            Math.random() * Math.PI * 2
        );

        this.scene.add(cube);

        // Si somos el cliente que origina la tirada, creamos el cuerpo físico
        // y lo simulamos localmente, emitiendo su posición por red.
        // Si somos un cliente receptor, NO simulamos física propia: solo
        // recibiremos posiciones por socket y las aplicaremos directamente.
        if (esLocal) {
            this.lanzarDadoConFisica(cube);
        } else {
            this.dadosEnCaida.set(diceId, { mesh: cube, body: null, asentado: false, esLocal: false });
        }

        return cube;
    }

    lanzarDadoConFisica(mesh) {
        const forma = new CANNON.Box(new CANNON.Vec3(1, 1, 1)); // half-extents = 1 (caja de 2x2x2)
        const body = new CANNON.Body({
            mass: 1,
            shape: forma,
            material: this.materialFisicoDado,
            linearDamping: 0.35,
            angularDamping: 0.5
        });

        body.position.set(mesh.position.x, mesh.position.y, mesh.position.z);
        body.quaternion.set(mesh.quaternion.x, mesh.quaternion.y, mesh.quaternion.z, mesh.quaternion.w);

        // Velocidad inicial: empuje hacia el punto de caída de la zona elegida,
        // calculado a partir de la distancia y del tiempo aproximado de caída
        // (gravedad -55, velocidad vertical inicial -2). Así los dados aterrizan
        // en la zona y se quedan ahí, sin deslizarse después hacia una rejilla.
        const angulo = mesh.userData.anguloIndividual ?? mesh.userData.anguloLanzamiento ?? (Math.random() * Math.PI * 2);
        const distanciaOrigen = Math.hypot(
            (mesh.userData.posXCaida ?? 0) - mesh.position.x,
            (mesh.userData.posZCaida ?? 0) - mesh.position.z
        );
        const alturaCaida = Math.max(1, mesh.position.y - 1);
        const tiempoCaida = (-2 + Math.sqrt(4 + 2 * 55 * alturaCaida)) / 55;
        const fuerzaHorizontal = Math.max(5, (distanciaOrigen - 1.5) / (tiempoCaida * 0.95));

        body.velocity.set(
            Math.cos(angulo) * fuerzaHorizontal,
            -2,
            Math.sin(angulo) * fuerzaHorizontal
        );
        body.angularVelocity.set(
            (Math.random() * 10) - 5,
            (Math.random() * 10) - 5,
            (Math.random() * 10) - 5
        );

        this.mundoFisico.addBody(body);

        this.dadosEnCaida.set(mesh.userData.diceId, {
            mesh,
            body,
            asentado: false,
            esLocal: true,
            ultimoEnvioMs: 0
        });
    }

    orientarCaraSuperior(mesh, resultado) {
        mesh.rotation.set(0, 0, 0);

        switch (Number(resultado)) {
            case 1: break;
            case 2: mesh.rotation.x = Math.PI / 2; break;
            case 3: mesh.rotation.z = -Math.PI / 2; break;
            case 4: mesh.rotation.z = Math.PI / 2; break;
            case 5: mesh.rotation.x = -Math.PI / 2; break;
            case 6: mesh.rotation.x = Math.PI; break;
            default: break;
        }
    }

    // Calcula cuántos grados hay que pre-rotar la textura de una cara concreta
    // para que, tras la rotación del cubo entero (orientarCaraSuperior), el
    // número se vea siempre vertical visto desde la cámara (eje +Y mundial).
    // Solo importa el ángulo para la cara que queda mirando hacia la cámara;
    // las demás no son visibles, pero se incluyen por completitud.
    rotacionCompensacionPorCara(resultado, indiceCara) {
        // Tabla [resultado]: { caraVisible: índice de la cara que queda arriba, angulo: grados a compensar }
        // Se ajusta empíricamente según la convención UV de THREE.BoxGeometry.
        const tabla = {
            1: { caraVisible: 2, angulo: 0 },
            2: { caraVisible: 5, angulo: 180 },
            3: { caraVisible: 1, angulo: -90 },
            4: { caraVisible: 0, angulo: 90 },
            5: { caraVisible: 4, angulo: 0 },
            6: { caraVisible: 3, angulo: 0 }
        };

        const entrada = tabla[resultado];
        if (!entrada || entrada.caraVisible !== indiceCara) return 0;
        return entrada.angulo;
    }

    // Ornamento grabado estilo Q-Workshop / Cthulhu: marco octogonal doble,
    // tentáculos rizados en las esquinas y pequeños ojos arcanos en los
    // puntos cardinales. Se dibuja solo en el borde, dejando el centro limpio
    // para que el número sea siempre muy legible.
    dibujarOrnamentoCthulhu(ctx, colorTinta) {
        const centro = 128;
        ctx.save();
        ctx.strokeStyle = colorTinta;
        ctx.fillStyle = colorTinta;
        ctx.globalAlpha = 0.85;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        // Doble marco octogonal
        for (const [radio, grosor] of [[112, 2.6], [102, 1.3]]) {
            ctx.lineWidth = grosor;
            ctx.beginPath();
            for (let i = 0; i < 8; i++) {
                const angulo = (Math.PI / 4) * i + Math.PI / 8;
                const x = centro + Math.cos(angulo) * radio;
                const y = centro + Math.sin(angulo) * radio;
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.closePath();
            ctx.stroke();
        }

        // Tentáculos en las cuatro esquinas, rizándose hacia el interior
        for (let i = 0; i < 4; i++) {
            ctx.save();
            ctx.translate(centro, centro);
            ctx.rotate((Math.PI / 2) * i + Math.PI / 4);

            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.moveTo(80, -80);
            ctx.bezierCurveTo(62, -99, 34, -93, 40, -71);
            ctx.bezierCurveTo(44, -56, 62, -63, 55, -75);
            ctx.stroke();

            ctx.beginPath();
            ctx.arc(70, -86, 2.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
        }

        // Ojos arcanos en los cuatro puntos cardinales
        for (let i = 0; i < 4; i++) {
            ctx.save();
            ctx.translate(centro, centro);
            ctx.rotate((Math.PI / 2) * i);

            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(-11, -100);
            ctx.quadraticCurveTo(0, -113, 11, -100);
            ctx.quadraticCurveTo(0, -88, -11, -100);
            ctx.stroke();

            ctx.beginPath();
            ctx.arc(0, -100, 2.4, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
        }

        ctx.restore();
    }

    generarTexturaNumero(numero, colorFondo, anguloCompensacionGrados = 0, colorNumero = "#111111") {
        const canvas = document.createElement("canvas");
        canvas.width = 256;
        canvas.height = 256;

        const ctx = canvas.getContext("2d");
        ctx.fillStyle = colorFondo;
        ctx.fillRect(0, 0, 256, 256);

        // Bisel suave: oscurece solo los bordes, sin tocar el centro del número
        const degradado = ctx.createRadialGradient(128, 128, 62, 128, 128, 181);
        degradado.addColorStop(0, "rgba(0, 0, 0, 0)");
        degradado.addColorStop(1, "rgba(0, 0, 0, 0.22)");
        ctx.fillStyle = degradado;
        ctx.fillRect(0, 0, 256, 256);

        // Ornamento grabado alrededor: tinta oscura sobre dados claros y
        // clara sobre dados oscuros, calculada a partir del color del dado.
        this.dibujarOrnamentoCthulhu(ctx, this.elegirColorOrnamentoPorFondo(colorFondo));

        ctx.save();
        ctx.translate(128, 128);
        ctx.rotate((anguloCompensacionGrados * Math.PI) / 180);
        ctx.fillStyle = colorNumero;
        ctx.font = "bold 130px Arial, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(numero), 0, 4);
        ctx.restore();

        const texture = new THREE.CanvasTexture(canvas);
        texture.needsUpdate = true;
        return texture;
    }

    removerTiradaDeEscena(tirada) {
        if (!tirada?.diceMeshes?.length) return;

        tirada.diceMeshes.forEach(mesh => {
            // Si el dado todavía estaba cayendo, limpiamos también su cuerpo
            // físico y su entrada de seguimiento para no dejar nada huérfano.
            const diceId = mesh.userData?.diceId;
            const infoCaida = diceId ? this.dadosEnCaida.get(diceId) : null;
            if (infoCaida) {
                if (infoCaida.body) {
                    this.mundoFisico.removeBody(infoCaida.body);
                }
                this.dadosEnCaida.delete(diceId);
            }

            this.scene.remove(mesh);
            mesh.geometry?.dispose();

            if (Array.isArray(mesh.material)) {
                mesh.material.forEach(m => {
                    if (m.map) m.map.dispose();
                    m.dispose();
                });
            } else if (mesh.material) {
                if (mesh.material.map) mesh.material.map.dispose();
                mesh.material.dispose();
            }
        });
    }

    limpiarPantalla() {
        while (this.tiradasActivas.length > 0) {
            this.removerTiradaDeEscena(this.tiradasActivas.shift());
        }

        debugLog("Mesa limpiada");
    }

    actualizarFisica() {
        if (!this.mundoFisico || !this.dadosEnCaida.size) return;

        const pasoFijo = 1 / 60;
        this.mundoFisico.step(pasoFijo);

        for (const [diceId, info] of this.dadosEnCaida) {
            if (info.asentado) continue;

            if (info.esLocal && info.body) {
                // Sincronizar mesh visual con el cuerpo físico simulado localmente.
                info.mesh.position.set(info.body.position.x, info.body.position.y, info.body.position.z);
                info.mesh.quaternion.set(
                    info.body.quaternion.x,
                    info.body.quaternion.y,
                    info.body.quaternion.z,
                    info.body.quaternion.w
                );

                // Emitir posición/rotación por red con throttle (~20/seg).
                const ahora = performance.now();
                if (!info.ultimoEnvioMs || (ahora - info.ultimoEnvioMs) >= 50) {
                    info.ultimoEnvioMs = ahora;
                    game.socket.emit(SOCKET_NAME, {
                        action: "fisica",
                        diceId,
                        x: info.body.position.x,
                        y: info.body.position.y,
                        z: info.body.position.z,
                        qx: info.body.quaternion.x,
                        qy: info.body.quaternion.y,
                        qz: info.body.quaternion.z,
                        qw: info.body.quaternion.w
                    });
                }

                // Detectar si el dado se ha asentado (velocidad lineal y angular bajas).
                const velocidadLineal = info.body.velocity.length();
                const velocidadAngular = info.body.angularVelocity.length();

                if (velocidadLineal < this.UMBRAL_VELOCIDAD_ASENTADO &&
                    velocidadAngular < this.UMBRAL_ANGULAR_ASENTADO) {
                    info._framesQuiet = (info._framesQuiet ?? 0) + 1;
                } else {
                    info._framesQuiet = 0;
                }
                info._framesVida = (info._framesVida ?? 0) + 1;

                // Pla si una cara mira gairebé del tot amunt.
                let maximaY = -Infinity;
                for (let i = 0; i < 6; i++) {
                    const y = this.NORMALES_CARAS[i].clone().applyQuaternion(info.mesh.quaternion).y;
                    if (y > maximaY) maximaY = y;
                }
                const estaPla = maximaY > 0.985;
                const aPropTaula = info.body.position.y <= 2.2;

                // S'assenta quan porta quiet una estona. Si està a la taula però de
                // cantó/punta (no pla), el deixem una mica més perquè la física provi
                // de tombar-lo; si igualment s'hi queda, el forcem pla per timeout.
                const quietPla = estaPla && (info._framesQuiet ?? 0) > 10;
                const quietTaula = aPropTaula && (info._framesQuiet ?? 0) > 20;
                const timeoutTaula = aPropTaula && (info._framesVida ?? 0) > 240 && velocidadLineal < 0.8;
                if (quietPla || quietTaula || timeoutTaula) {
                    this.asentarDado(diceId, info, true);
                }
            }
            // Si no es local (cliente receptor), no hacemos nada aquí:
            // la posición se actualiza directamente al recibir el evento de red
            // ("fisica" o "asentado"), no en este bucle.
        }
    }

    // Normales locales de las 6 caras de THREE.BoxGeometry (índices de
    // material: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z).
    NORMALES_CARAS = [
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(-1, 0, 0),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(0, 0, -1)
    ];

    // Dirección local hacia el borde superior del canvas en cada cara, según
    // el mapeo UV de THREE.BoxGeometry.
    ARRIBA_CANVAS_CARAS = [
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 1, 0)
    ];

    // Dirección local hacia la derecha del canvas en cada cara.
    DERECHA_CANVAS_CARAS = [
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(-1, 0, 0)
    ];

    // Rotación que deja una cara concreta mirando a la cámara (+Y) con su
    // número vertical y derecho (arriba del número = -Z en pantalla).
    quaternionCaraDerecha(mesh, indiceCara) {
        const angulo = this.rotacionCompensacionPorCara(
            mesh.userData.resultadoFinal, indiceCara
        ) * Math.PI / 180;
        const normal = this.NORMALES_CARAS[indiceCara];
        const arribaNumero = this.ARRIBA_CANVAS_CARAS[indiceCara].clone()
            .multiplyScalar(Math.cos(angulo))
            .addScaledVector(this.DERECHA_CANVAS_CARAS[indiceCara], Math.sin(angulo))
            .normalize();
        const tercerEje = new THREE.Vector3().crossVectors(normal, arribaNumero).normalize();

        const baseLocal = new THREE.Matrix4().makeBasis(normal, arribaNumero, tercerEje);
        const baseMundo = new THREE.Matrix4().makeBasis(
            new THREE.Vector3(0, 1, 0),
            new THREE.Vector3(0, 0, -1),
            new THREE.Vector3(-1, 0, 0)
        );
        const rotacion = baseMundo.multiply(baseLocal.transpose());
        return new THREE.Quaternion().setFromRotationMatrix(rotacion);
    }

    // Orientación "derecha" para el dado: conserva la cara que ha quedado
    // mirando hacia arriba tras la caída (sin cambiar el número) y la coloca
    // plana y vertical. Se usa al arrastrar i per calcular la correcció d'escora.
    orientacionRecta(mesh) {
        let caraArriba = 2;
        let maximaY = -Infinity;
        for (let i = 0; i < 6; i++) {
            const y = this.NORMALES_CARAS[i].clone().applyQuaternion(mesh.quaternion).y;
            if (y > maximaY) {
                maximaY = y;
                caraArriba = i;
            }
        }
        return this.quaternionCaraDerecha(mesh, caraArriba);
    }

    // Elimina la inclinació residual quan el dau s'assenta: gira el dau el mínim
    // perquè la cara de dalt quedi perfectament plana, conservant el gir (yaw) i
    // per tant la cara visible. Retorna { quaternion, inclinat }.
    corregirInclinacioAssentament(mesh) {
        let caraArriba = 2;
        let maximaY = -Infinity;
        for (let i = 0; i < 6; i++) {
            const y = this.NORMALES_CARAS[i].clone().applyQuaternion(mesh.quaternion).y;
            if (y > maximaY) {
                maximaY = y;
                caraArriba = i;
            }
        }

        const normalMon = this.NORMALES_CARAS[caraArriba].clone().applyQuaternion(mesh.quaternion);
        const objectiu = new THREE.Vector3(0, 1, 0);
        const dot = THREE.MathUtils.clamp(normalMon.dot(objectiu), -1, 1);
        const angle = Math.acos(dot);

        if (angle < 0.005) {
            return { quaternion: mesh.quaternion.clone(), inclinat: false, caraArriba };
        }

        const eix = new THREE.Vector3().crossVectors(normalMon, objectiu);
        if (eix.lengthSq() < 1e-8) {
            return { quaternion: mesh.quaternion.clone(), inclinat: false, caraArriba };
        }
        eix.normalize();
        const correccio = new THREE.Quaternion().setFromAxisAngle(eix, angle);
        const quaternionPlana = correccio.clone().multiply(mesh.quaternion.clone());
        return { quaternion: quaternionPlana, inclinat: true, caraArriba };
    }

    // Interpola suavemente la rotación (y opcionalmente la posición) de un dado.
    // Un contador por mesh cancela animaciones anteriores si el dado se agarra
    // de nuevo antes de que acaben.
    animarHaciaQuaternion(mesh, quaternionFinal, duracionMs = 300, posicionFinal = null) {
        const token = (mesh.userData._animacionId ?? 0) + 1;
        mesh.userData._animacionId = token;

        const rotacionInicial = mesh.quaternion.clone();
        const posicionInicial = mesh.position.clone();
        const inicioMs = performance.now();

        const paso = () => {
            if (mesh.userData._animacionId !== token) return;
            const t = Math.min(1, (performance.now() - inicioMs) / duracionMs);
            const tSuave = 1 - Math.pow(1 - t, 3); // ease-out cúbico

            mesh.quaternion.slerpQuaternions(rotacionInicial, quaternionFinal, tSuave);
            if (posicionFinal) {
                mesh.position.lerpVectors(posicionInicial, posicionFinal, tSuave);
            }
            if (t < 1) {
                requestAnimationFrame(paso);
            } else {
                mesh.quaternion.copy(quaternionFinal);
                if (posicionFinal) mesh.position.copy(posicionFinal);
            }
        };
        requestAnimationFrame(paso);
    }

    // Saca el dado del sistema de física. Si ha quedat una mica escorat, aplica
    // una correcció mínima perquè la cara de dalt quedi perfectament plana (sense
    // canviar quina cara mira amunt ni el gir horitzontal, així no "boten" els
    // números). També l'asseu a l'alçada exacta del terra. L'estat emès per
    // socket ja porta la rotació/posició corregides.
    asentarDado(diceId, info, emitirPorRed, estadoRed = null) {
        if (info.asentado) return;
        info.asentado = true;
        this.dadosEnCaida.delete(diceId);

        if (info.body) {
            this.mundoFisico.removeBody(info.body);
        }

        const mesh = info.mesh;
        if (estadoRed) {
            if (Number.isFinite(estadoRed.x) && Number.isFinite(estadoRed.y) && Number.isFinite(estadoRed.z)) {
                mesh.position.set(estadoRed.x, estadoRed.y, estadoRed.z);
            }
            if (estadoRed.qx != null && estadoRed.qy != null && estadoRed.qz != null && estadoRed.qw != null) {
                mesh.quaternion.set(estadoRed.qx, estadoRed.qy, estadoRed.qz, estadoRed.qw);
            }
        }

        // Red de seguridad: ningún dado asentado puede quedar fuera de pantalla.
        const dentro = this.limitarPuntoALaMesa(mesh.position.x, mesh.position.z);
        mesh.position.x = dentro.x;
        mesh.position.z = dentro.z;

        // Correcció suau de l'escora residual: si el dau ha quedat tort, el
        // deixem totalment de peu respectant la cara i l'orientació de la caiguda.
        // També el baixem a y=1 si era a alçada de taula (cantó/punta).
        const { quaternion: qPlana, inclinat } = this.corregirInclinacioAssentament(mesh);
        const yFinal = (mesh.position.y <= 2.2) ? 1 : mesh.position.y;
        const calBaixar = Math.abs(mesh.position.y - yFinal) > 0.01;
        if (inclinat || calBaixar) {
            const posFinal = new THREE.Vector3(mesh.position.x, yFinal, mesh.position.z);
            this.animarHaciaQuaternion(mesh, qPlana, 140, posFinal);
        } else {
            mesh.position.y = yFinal;
        }

        if (emitirPorRed) {
            // Emetem l'estat ja corregit perquè tots els clients el vegin pla.
            const qFinal = inclinat ? qPlana : mesh.quaternion;
            game.socket.emit(SOCKET_NAME, {
                action: "asentado",
                diceId,
                x: mesh.position.x,
                y: mesh.position.y,
                z: mesh.position.z,
                qx: qFinal.x,
                qy: qFinal.y,
                qz: qFinal.z,
                qw: qFinal.w
            });
        }
    }

    // Aplica una actualización de física recibida por red (cliente receptor).
    aplicarFisicaRemota(diceId, x, y, z, qx, qy, qz, qw) {
        const info = this.dadosEnCaida.get(diceId);
        if (!info || info.asentado) return;

        info.mesh.position.set(x, y, z);
        info.mesh.quaternion.set(qx, qy, qz, qw);
    }

    // Recibe la señal de que el cliente origen ya asentó el dado: aplicamos
    // exactamente su transformación final, sin enderezarlo.
    aplicarAsentadoRemoto(diceId, x, y, z, qx, qy, qz, qw) {
        const info = this.dadosEnCaida.get(diceId);
        if (!info || info.asentado) return;

        this.asentarDado(diceId, info, false, { x, y, z, qx, qy, qz, qw });
    }

    animate = () => {
        requestAnimationFrame(this.animate);
        this.actualizarFisica();
        if (this.renderer && this.scene && this.camera) {
            this.renderer.render(this.scene, this.camera);
        }
    };
}

let globalDice3DManagerInstance = null;

function extraerDadosDeRoll(rollData) {
    const dados = [];

    // Foundry moderno guarda los dados dentro de "terms" (class "Die"),
    // no en "dice" (que suele venir vacío como legado).
    const terms = rollData?.terms || [];
    for (const term of terms) {
        const claseDie =
            (typeof Die !== "undefined" && term instanceof Die) ||
            (foundry?.dice?.terms?.Die && term instanceof foundry.dice.terms.Die);

        const pareceDie =
            term?.class === "Die" || (term?.faces != null && term?.results != null);

        if (!claseDie && !pareceDie) continue;
        dados.push(term);
    }

    // Fallback por si alguna versión / sistema sí rellena "dice".
    if (!dados.length && rollData?.dice?.length) {
        dados.push(...rollData.dice);
    }

    return dados;
}

function extraerResultadosD6(chatMessage) {
    const resultadosD6 = [];
    const rolls = chatMessage?.rolls || [];

    debugLog("Extrayendo resultados de rolls", rolls);

    for (const roll of rolls) {
        const rollData = typeof roll === "string" ? JSON.parse(roll) : roll;
        const dados = extraerDadosDeRoll(rollData);

        for (const die of dados) {
            const faces = Number(die.faces ?? die.f ?? 0);
            if (faces !== 6) continue;

            const results = die.results || die.r || [];
            for (const res of results) {
                // Ignoramos descartes (ej. en kh/kl) para no contar dados que no aplican.
                if (res?.active === false || res?.discarded === true) continue;

                const valor = typeof res === "object" ? (res.result ?? res.v) : res;
                if (valor != null) resultadosD6.push(Number(valor));
            }
        }
    }

    debugLog("Resultados d6 extraídos", resultadosD6);
    return resultadosD6;
}

Hooks.once("init", () => {
    debugLog("Hook init");

    // Ajusts ocults (sense entrada a Configuració): cadascú desa el seu color
    // ràpid en l'àmbit "client". "gmDiceColor" es conserva per migrar el color
    // que el Master havia triat a la v1.7.0.
    game.settings.register(MODULE_ID, "diceColor", {
        name: "Color ràpid dels daus",
        scope: "client",
        config: false,
        type: String,
        default: ""
    });

    game.settings.register(MODULE_ID, "gmDiceColor", {
        name: "Color ràpid dels daus del Master (heretat)",
        scope: "world",
        config: false,
        type: String,
        default: ""
    });

    game.socket.on(SOCKET_NAME, data => {
        debugLog("Socket recibido", {
            clienteActual: game.user?.id,
            data
        });

        if (!globalDice3DManagerInstance) return;
        if (!data?.action) return;

        if (data.action === "roll") {
            if (String(data.propietarioId) === String(game.user?.id)) return;

            globalDice3DManagerInstance.procesarNuevaTirada(
                data.resultados || [],
                data.propietarioId,
                data.desvioX,
                data.desvioZ,
                data.idsDados || null,
                false, // esLocal: este cliente solo recibe, no simula la física
                data.colorFondo ?? null,
                data.colorNumero ?? null,
                data.anguloLanzamiento ?? null
            );
        }

        if (data.action === "fisica") {
            globalDice3DManagerInstance.aplicarFisicaRemota(
                data.diceId,
                data.x, data.y, data.z,
                data.qx, data.qy, data.qz, data.qw
            );
        }

        if (data.action === "asentado") {
            globalDice3DManagerInstance.aplicarAsentadoRemoto(
                data.diceId, data.x, data.y, data.z,
                data.qx, data.qy, data.qz, data.qw
            );
        }

        if (data.action === "move") {
            globalDice3DManagerInstance.aplicarMovimientoRemoto(
                data.diceId,
                data.x,
                data.z,
                data.qx, data.qy, data.qz, data.qw
            );
        }

        if (data.action === "moveEnd") {
            globalDice3DManagerInstance.aplicarFinMovimientoRemoto(
                data.diceId, data.x, data.z,
                data.qx, data.qy, data.qz, data.qw
            );
        }

        if (data.action === "userColor" || data.action === "gmColor") {
            const userId = data.userId ?? data.gmId;
            if (String(userId) === String(game.user?.id)) return;
            globalDice3DManagerInstance.aplicarColorDadosDelPropietari(userId, data.color);
        }

        if (data.action === "clear") {
            globalDice3DManagerInstance.limpiarPantalla();
        }
    });

    Hooks.on("createChatMessage", (chatMessage, options, userId) => {
        // En Foundry v14 el autor del mensaje está en "author", no en "user"
        // (en versiones antiguas era "user"). Usamos fallback por compatibilidad.
        const autorId = chatMessage?.author?.id ?? chatMessage?.user?.id ?? userId;

        debugLog("createChatMessage disparado", {
            clienteActual: game.user?.id,
            userIdHook: userId,
            messageUserId: autorId,
            chatMessage
        });

        if (!globalDice3DManagerInstance) return;
        if (String(autorId) !== String(game.user?.id)) return;

        const resultadosD6 = extraerResultadosD6(chatMessage);
        if (!resultadosD6.length) {
            debugLog("No se detectaron d6 en el mensaje");
            return;
        }

        const { desvioGrupoX, desvioGrupoZ, idsDados, colorFondo, colorNumero, anguloLanzamiento } =
            globalDice3DManagerInstance.procesarNuevaTirada(
                resultadosD6,
                game.user.id
            );

        const paqueteRed = {
            action: "roll",
            resultados: resultadosD6,
            propietarioId: game.user.id,
            desvioX: desvioGrupoX,
            desvioZ: desvioGrupoZ,
            idsDados,
            colorFondo,
            colorNumero,
            anguloLanzamiento
        };

        debugLog("Emitiendo paquete de red", paqueteRed);
        game.socket.emit(SOCKET_NAME, paqueteRed);
    });
});

Hooks.once("ready", () => {
    debugLog("Hook ready");

    globalDice3DManagerInstance = new Dice3DManager();

    const apiDaus = {
        manager: globalDice3DManagerInstance,
        test: (resultados = [1, 3, 6], propietarioId = game.user?.id) =>
            globalDice3DManagerInstance?.procesarNuevaTirada(resultados, propietarioId),
        clear: () => globalDice3DManagerInstance?.limpiarPantalla(),
        obrirColor: () => {
            const panell = document.getElementById("daus-color-panell");
            if (panell) panell.hidden = !panell.hidden;
        },
        setColor: (hex) => {
            if (hex && !globalDice3DManagerInstance?.normalizarHex(hex)) return false;
            globalDice3DManagerInstance?.canviarColorRapid(hex || "");
            return true;
        }
    };
    // Alias de compatibilitat amb la v1.7.0
    apiDaus.obrirColorGM = apiDaus.obrirColor;
    apiDaus.setGMColor = apiDaus.setColor;
    window.Daus3D = apiDaus;

    debugLog("API de depuración expuesta en window.Daus3D");
});