/* Smart Elevator CPS Frontend
 * Pure visualization & input client (all physics, SCAN, guards & safety run in Python).
 */

(() => {
  const NUM_FLOORS = 5;
  const FLOOR_HEIGHT = 3.0;
  const MAX_CHART_POINTS = 900;

  let ws = null;
  let latestSnapshot = null;
  let cameraMode = "iso";
  let lastTraceKey = "";
  let lastChartTime = -1;
  let prevPendingSet = new Set();
  const completedFloors = new Set();

  // ---------------------------------------------------------------------------
  // Build Section B: Vertical 5-Floor Selection List (F5 top -> F1 bottom)
  // ---------------------------------------------------------------------------
  const floorMatrix = document.getElementById("floor-matrix");
  const floorCards = {};

  for (let f = NUM_FLOORS; f >= 1; f--) {
    const unit = document.createElement("div");
    unit.className = "floor-unit";
    unit.dataset.floor = String(f);

    const hasUp = f < NUM_FLOORS;
    const hasDown = f > 1;
    const hallClass = hasUp && hasDown ? "hall-btns" : "hall-btns single";

    unit.innerHTML = `
      <div class="floor-unit-meta">
        <span class="floor-elev">Level ${f} · ${(f - 1) * 3} m</span>
        <span class="floor-status-tag" id="floor-tag-${f}">IDLE</span>
      </div>
      <button class="cabin-btn" data-floor="${f}" id="btn-floor-${f}" title="Select Floor ${f}">
        Floor ${f}
      </button>
      <div class="${hallClass}">
        ${hasUp ? `<button class="call-btn" data-floor="${f}" data-source="hall_up" title="Hall Call Up from F${f}">▲</button>` : ""}
        ${hasDown ? `<button class="call-btn" data-floor="${f}" data-source="hall_down" title="Hall Call Down from F${f}">▼</button>` : ""}
      </div>
    `;
    floorMatrix.appendChild(unit);
    floorCards[f] = unit;
  }

  floorMatrix.addEventListener("click", (e) => {
    const cabinBtn = e.target.closest(".cabin-btn");
    if (cabinBtn) {
      const f = Number(cabinBtn.dataset.floor);
      completedFloors.delete(f);
      sendCommand({ action: "call_floor", floor: f, source: "cabin" });
      return;
    }
    const hallBtn = e.target.closest(".call-btn");
    if (hallBtn) {
      const f = Number(hallBtn.dataset.floor);
      completedFloors.delete(f);
      sendCommand({
        action: "call_floor",
        floor: f,
        source: hallBtn.dataset.source,
      });
    }
  });

  // ---------------------------------------------------------------------------
  // Three.js 3D Elevator & Building Plant
  // ---------------------------------------------------------------------------
  const container = document.getElementById("three-container");
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xe2ecfb, 30, 68);

  const camera = new THREE.PerspectiveCamera(
    42,
    Math.max(1, container.clientWidth) / Math.max(1, container.clientHeight),
    0.1,
    120
  );

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 0);
  renderer.setSize(Math.max(1, container.clientWidth), Math.max(1, container.clientHeight));
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputEncoding = THREE.sRGBEncoding;
  container.appendChild(renderer.domElement);

  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 5.5;
  controls.maxDistance = 36;
  controls.maxPolarAngle = Math.PI * 0.49;

  // Lighting Setup
  const hemiLight = new THREE.HemisphereLight(0xffffff, 0xcbd5e1, 0.96);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 0.95);
  keyLight.position.set(14, 24, 16);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.width = 1536;
  keyLight.shadow.mapSize.height = 1536;
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 55;
  keyLight.shadow.camera.left = -12;
  keyLight.shadow.camera.right = 12;
  keyLight.shadow.camera.top = 18;
  keyLight.shadow.camera.bottom = -4;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.5);
  fillLight.position.set(-12, 10, -8);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.45);
  rimLight.position.set(-10, 14, 10);
  scene.add(rimLight);

  // Radial Alpha-Fade Texture so Studio Ground dissolves smoothly into Backdrop
  function createRadialAlphaTexture() {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext("2d");
    const grad = ctx.createRadialGradient(128, 128, 28, 128, 128, 128);
    grad.addColorStop(0, "#ffffff");
    grad.addColorStop(0.55, "#b0b0b0");
    grad.addColorStop(0.85, "#282828");
    grad.addColorStop(1, "#000000");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 256);
    return new THREE.CanvasTexture(c);
  }

  // Studio Floor & Architectural Multi-Tiered Pedestal
  const studioFloorMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.92,
    metalness: 0.04,
    transparent: true,
    alphaMap: createRadialAlphaTexture(),
  });
  const studioFloor = new THREE.Mesh(new THREE.CircleGeometry(24, 64), studioFloorMat);
  studioFloor.rotation.x = -Math.PI / 2;
  studioFloor.position.set(-1.65, -0.62, 0);
  studioFloor.receiveShadow = true;
  scene.add(studioFloor);

  const lightGrid = new THREE.GridHelper(28, 28, 0x94a3b8, 0xcbd5e1);
  lightGrid.position.set(-1.65, -0.605, 0);
  lightGrid.material.transparent = true;
  lightGrid.material.opacity = 0.28;
  scene.add(lightGrid);

  const darkGrid = new THREE.GridHelper(28, 28, 0x2563eb, 0x1e293b);
  darkGrid.position.set(-1.65, -0.605, 0);
  darkGrid.material.transparent = true;
  darkGrid.material.opacity = 0.42;
  scene.add(darkGrid);

  // Outer Plinth Tier (Dark Slate Trim + Glowing Blue Accent Band)
  const plinthTrimMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45, metalness: 0.35 });
  const outerPlinth = new THREE.Mesh(new THREE.BoxGeometry(11.2, 0.26, 6.8), plinthTrimMat);
  outerPlinth.position.set(-1.65, -0.48, 0);
  outerPlinth.receiveShadow = true;
  outerPlinth.castShadow = true;
  scene.add(outerPlinth);

  const accentStripMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x2563eb,
    emissiveIntensity: 0.55,
    roughness: 0.25,
  });
  const accentStrip = new THREE.Mesh(new THREE.BoxGeometry(11.24, 0.045, 6.84), accentStripMat);
  accentStrip.position.set(-1.65, -0.36, 0);
  scene.add(accentStrip);

  // Inner Raised Architectural Podium + Crisp Edge Rim
  const podiumMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.52, metalness: 0.08 });
  const innerPodium = new THREE.Mesh(new THREE.BoxGeometry(9.6, 0.18, 5.2), podiumMat);
  innerPodium.position.set(-1.65, -0.26, 0);
  innerPodium.receiveShadow = true;
  innerPodium.castShadow = true;
  scene.add(innerPodium);

  const podiumRimMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.35, metalness: 0.55 });
  const podiumRim = new THREE.Mesh(new THREE.BoxGeometry(9.66, 0.04, 5.26), podiumRimMat);
  podiumRim.position.set(-1.65, -0.185, 0);
  scene.add(podiumRim);

  // Front Entrance Steps (+Z)
  const stepMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.5 });
  const step1 = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.09, 0.55), stepMat);
  step1.position.set(-1.65, -0.305, 2.86);
  step1.receiveShadow = true;
  step1.castShadow = true;
  scene.add(step1);

  const step2 = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.09, 0.45), podiumMat);
  step2.position.set(-1.65, -0.395, 3.16);
  step2.receiveShadow = true;
  scene.add(step2);

  // Recessed Elevator Pit with Brushed Steel Rim & Hydraulic Buffers
  const pitMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.72, metalness: 0.2 });
  const pitBase = new THREE.Mesh(new THREE.BoxGeometry(3.45, 0.2, 3.25), pitMat);
  pitBase.position.set(0, -0.24, 0);
  pitBase.receiveShadow = true;
  scene.add(pitBase);

  const pitRimMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.35, metalness: 0.65 });
  const pitRim = new THREE.Mesh(new THREE.BoxGeometry(3.65, 0.05, 3.45), pitRimMat);
  pitRim.position.set(0, -0.155, 0);
  pitRim.receiveShadow = true;
  scene.add(pitRim);

  const bufferMat = new THREE.MeshStandardMaterial({ color: 0xf59e0b, metalness: 0.45, roughness: 0.3 });
  [-0.65, 0.65].forEach((bx) => {
    const buffer = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.24, 16), bufferMat);
    buffer.position.set(bx, -0.05, 0);
    buffer.castShadow = true;
    scene.add(buffer);
  });

  // Corner Plaza Bollards with Soft LED Caps
  const bollardCapMat = new THREE.MeshStandardMaterial({
    color: 0x93c5fd,
    emissive: 0x3b82f6,
    emissiveIntensity: 0.7,
  });
  [
    [-6.1, 2.2],
    [2.8, 2.2],
    [-6.1, -2.2],
    [2.8, -2.2],
  ].forEach(([bx, bz]) => {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.08, 0.56, 16), plinthTrimMat);
    post.position.set(bx, 0.11, bz);
    post.castShadow = true;
    scene.add(post);

    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.072, 0.06, 16), bollardCapMat);
    cap.position.set(bx, 0.41, bz);
    scene.add(cap);
  });

  // Structural Shaft Frame & Guide Rails (0 m to 14.9 m)
  const steelDarkMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.65, roughness: 0.32 });
  const railMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.58, roughness: 0.28 });
  const shaftColumns = [
    [-1.55, -1.45],
    [1.55, -1.45],
    [-1.55, 1.45],
    [1.55, 1.45],
  ];
  shaftColumns.forEach(([cx, cz]) => {
    const col = new THREE.Mesh(new THREE.BoxGeometry(0.14, 15.2, 0.14), railMat);
    col.position.set(cx, 7.45, cz);
    col.castShadow = true;
    scene.add(col);
  });

  // Interior Cabin T-Rails
  [-1.34, 1.34].forEach((rx) => {
    const guide = new THREE.Mesh(new THREE.BoxGeometry(0.06, 14.8, 0.08), steelDarkMat);
    guide.position.set(rx, 7.35, 0);
    scene.add(guide);
  });

  // Counterweight Rails (Rear of shaft)
  [-0.55, 0.55].forEach((rx) => {
    const cwRail = new THREE.Mesh(new THREE.BoxGeometry(0.05, 14.8, 0.05), steelDarkMat);
    cwRail.position.set(rx, 7.35, -1.26);
    scene.add(cwRail);
  });

  // Translucent Glass Shaft Enclosure
  const glassShaftMat = new THREE.MeshPhysicalMaterial({
    color: 0xdbeafe,
    transparent: true,
    opacity: 0.16,
    roughness: 0.08,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const backGlass = new THREE.Mesh(new THREE.PlaneGeometry(3.0, 14.9), glassShaftMat);
  backGlass.position.set(0, 7.4, -1.45);
  scene.add(backGlass);

  const rightGlass = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 14.9), glassShaftMat);
  rightGlass.rotation.y = Math.PI / 2;
  rightGlass.position.set(1.55, 7.4, 0);
  scene.add(rightGlass);

  // Machine Room Housing & Rotating Traction Sheave on Roof (y = 15.0 m)
  const capMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, metalness: 0.18, roughness: 0.35 });
  const topSlab = new THREE.Mesh(new THREE.BoxGeometry(3.7, 0.28, 3.4), capMat);
  topSlab.position.set(0, 14.95, 0);
  topSlab.castShadow = true;
  scene.add(topSlab);

  const machineRoom = new THREE.Mesh(
    new THREE.BoxGeometry(2.8, 1.15, 2.5),
    new THREE.MeshPhysicalMaterial({
      color: 0xe0e7ff,
      transparent: true,
      opacity: 0.45,
      roughness: 0.12,
    })
  );
  machineRoom.position.set(0, 15.66, 0);
  scene.add(machineRoom);

  const machineRoofMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.65, roughness: 0.32 });
  const machineRoof = new THREE.Mesh(new THREE.BoxGeometry(3.1, 0.18, 2.8), machineRoofMat);
  machineRoof.position.set(0, 16.32, 0);
  scene.add(machineRoof);

  const sheaveGroup = new THREE.Group();
  sheaveGroup.position.set(0, 15.55, -0.35);
  const sheaveWheel = new THREE.Mesh(
    new THREE.CylinderGeometry(0.55, 0.55, 0.18, 24),
    new THREE.MeshStandardMaterial({ color: 0x2563eb, metalness: 0.6, roughness: 0.3 })
  );
  sheaveWheel.rotation.z = Math.PI / 2;
  sheaveGroup.add(sheaveWheel);
  const spokeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.3 });
  const spokeA = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.96, 0.08), spokeMat);
  const spokeB = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.08, 0.96), spokeMat);
  sheaveGroup.add(spokeA, spokeB);
  scene.add(sheaveGroup);

  // Architectural 5-Story Building Wing (Left of Shaft)
  const floorColors = [0x1e293b, 0x2563eb, 0x3b82f6, 0x6366f1, 0x7c3aed];
  const floorBeacons = {};
  const slabMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.42 });
  const facadeGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0x93c5fd,
    transparent: true,
    opacity: 0.24,
    roughness: 0.1,
    side: THREE.DoubleSide,
  });

  // Outer Building Columns
  [
    [-5.0, -1.4],
    [-5.0, 1.4],
  ].forEach(([bx, bz]) => {
    const col = new THREE.Mesh(new THREE.BoxGeometry(0.18, 15.1, 0.18), slabMat);
    col.position.set(bx, 7.45, bz);
    col.castShadow = true;
    scene.add(col);
  });

  const floorSpriteUpdaters = [];
  function makeFloorSprite(label, sublabel) {
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = 92;
    const ctx = canvas.getContext("2d");
    const tex = new THREE.CanvasTexture(canvas);

    function draw(isDark) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = isDark ? "#0f172a" : "#fcfaf5";
      ctx.strokeStyle = isDark ? "#3b82f6" : "#2563eb";
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.roundRect(6, 6, 288, 80, 16);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isDark ? "#f5f2ea" : "#0f172a";
      ctx.font = "bold 32px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, 150, 34);

      ctx.fillStyle = isDark ? "#93c5fd" : "#4f46e5";
      ctx.font = "600 20px Segoe UI, sans-serif";
      ctx.fillText(sublabel, 150, 65);
      tex.needsUpdate = true;
    }

    draw(true);
    floorSpriteUpdaters.push(draw);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex }));
    sprite.scale.set(2.35, 0.72, 1);
    return sprite;
  }

  for (let f = 1; f <= NUM_FLOORS; f++) {
    const fy = (f - 1) * FLOOR_HEIGHT;

    // Floor Slab extending left of the elevator shaft
    const slab = new THREE.Mesh(new THREE.BoxGeometry(3.65, 0.18, 2.9), slabMat);
    slab.position.set(-3.35, fy - 0.09, 0);
    slab.receiveShadow = true;
    slab.castShadow = true;
    scene.add(slab);

    // Distinct floor color fascia trim
    const trimMat = new THREE.MeshStandardMaterial({ color: floorColors[f - 1], roughness: 0.35 });
    const fascia = new THREE.Mesh(new THREE.BoxGeometry(3.68, 0.12, 0.14), trimMat);
    fascia.position.set(-3.35, fy - 0.05, 1.44);
    scene.add(fascia);

    // Shaft Horizontal Ring Beam at each floor
    const ringFront = new THREE.Mesh(new THREE.BoxGeometry(3.22, 0.1, 0.1), trimMat);
    ringFront.position.set(0, fy - 0.04, 1.45);
    scene.add(ringFront);

    const ringBack = new THREE.Mesh(new THREE.BoxGeometry(3.22, 0.1, 0.1), trimMat);
    ringBack.position.set(0, fy - 0.04, -1.45);
    scene.add(ringBack);

    // Glass Safety Balcony Railing along landing front
    const railGlass = new THREE.Mesh(new THREE.PlaneGeometry(3.25, 0.92), facadeGlassMat);
    railGlass.position.set(-3.35, fy + 0.46, 1.4);
    scene.add(railGlass);

    const handrail = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.05, 0.07), steelDarkMat);
    handrail.position.set(-3.35, fy + 0.94, 1.4);
    scene.add(handrail);

    // Landing Threshold Doorway Frame facing the shaft
    const jambL = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.35, 0.16), steelDarkMat);
    jambL.position.set(-1.55, fy + 1.18, -1.05);
    const jambR = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.35, 0.16), steelDarkMat);
    jambR.position.set(-1.55, fy + 1.18, 1.05);
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.14, 2.26), trimMat);
    lintel.position.set(-1.55, fy + 2.38, 0);
    scene.add(jambL, jambR, lintel);

    // High-DPI Floor Signage
    const tag = f === 1 ? "LOBBY · 0 m" : f === 5 ? "PENTHOUSE · 12 m" : `LEVEL · ${fy} m`;
    const sprite = makeFloorSprite(`FLOOR ${f}`, tag);
    sprite.position.set(-3.45, fy + 1.45, 1.55);
    scene.add(sprite);

    // Floor Beacon Sphere
    const beacon = new THREE.Mesh(
      new THREE.SphereGeometry(0.22, 22, 22),
      new THREE.MeshStandardMaterial({ color: 0xbae6fd, emissive: 0x000000 })
    );
    beacon.position.set(-1.85, fy + 1.95, 1.48);
    scene.add(beacon);
    floorBeacons[f] = beacon;
  }

  // Building Roof Slab over Left Wing
  const wingRoof = new THREE.Mesh(new THREE.BoxGeometry(3.75, 0.24, 3.05), capMat);
  wingRoof.position.set(-3.35, 14.95, 0);
  wingRoof.castShadow = true;
  scene.add(wingRoof);

  // Counterweight Assembly
  const counterweight = new THREE.Mesh(
    new THREE.BoxGeometry(1.15, 1.6, 0.24),
    new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.65, roughness: 0.35 })
  );
  counterweight.position.set(0, 12.0 + 1.0, -1.25);
  scene.add(counterweight);

  // 3D Elevator Cabin Group (origin at cabin floor y = 0..12)
  const cabinGroup = new THREE.Group();
  scene.add(cabinGroup);

  const cabinFrameMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    metalness: 0.55,
    roughness: 0.3,
  });
  const cabinBodyMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.15,
    roughness: 0.25,
  });
  const cabinAccentMat = new THREE.MeshStandardMaterial({
    color: 0x2563eb,
    metalness: 0.35,
    roughness: 0.25,
  });

  // Cabin Floor & Roof
  const cabinFloor = new THREE.Mesh(new THREE.BoxGeometry(2.55, 0.18, 2.35), cabinAccentMat);
  cabinFloor.position.y = 0.09;
  cabinFloor.castShadow = true;
  cabinGroup.add(cabinFloor);

  const cabinRoof = new THREE.Mesh(new THREE.BoxGeometry(2.55, 0.18, 2.35), cabinAccentMat);
  cabinRoof.position.y = 2.42;
  cabinRoof.castShadow = true;
  cabinGroup.add(cabinRoof);

  // Cabin Ceiling Light Panel + PointLight
  const ceilingPanelMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xe0f2fe,
    emissiveIntensity: 0.8,
  });
  const ceilingPanel = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.04, 1.7), ceilingPanelMat);
  ceilingPanel.position.set(0, 2.31, 0);
  cabinGroup.add(ceilingPanel);

  const cabinLight = new THREE.PointLight(0xe0f2fe, 0.7, 5.5);
  cabinLight.position.set(0, 2.0, 0);
  cabinGroup.add(cabinLight);

  // Cabin Back & Corner Pillars
  const cabinBack = new THREE.Mesh(new THREE.BoxGeometry(2.45, 2.18, 0.12), cabinBodyMat);
  cabinBack.position.set(0, 1.25, -1.1);
  cabinGroup.add(cabinBack);

  const cabinWallMat = new THREE.MeshPhysicalMaterial({
    color: 0xe0f2fe,
    transparent: true,
    opacity: 0.45,
    roughness: 0.12,
  });
  const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.18, 2.15), cabinWallMat);
  leftWall.position.set(-1.21, 1.25, 0);
  cabinGroup.add(leftWall);

  const rightWall = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.18, 2.15), cabinWallMat);
  rightWall.position.set(1.21, 1.25, 0);
  cabinGroup.add(rightWall);

  // Corner mullions on cabin
  [
    [-1.22, 1.12],
    [1.22, 1.12],
    [-1.22, -1.12],
    [1.22, -1.12],
  ].forEach(([mx, mz]) => {
    const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.24, 0.1), cabinFrameMat);
    mullion.position.set(mx, 1.25, mz);
    cabinGroup.add(mullion);
  });

  // Interior Payload Plinth (scales subtly with weight_kg so load is visible in 3D)
  const loadMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.35 });
  const loadPlinth = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.5, 0.9), loadMat);
  loadPlinth.position.set(0, 0.43, -0.2);
  loadPlinth.visible = false;
  cabinGroup.add(loadPlinth);

  // Status Halo Strip on Cabin Roof
  const haloMat = new THREE.MeshStandardMaterial({
    color: 0x3b82f6,
    emissive: 0x2563eb,
    emissiveIntensity: 0.65,
  });
  const cabinHalo = new THREE.Mesh(new THREE.BoxGeometry(2.62, 0.12, 2.42), haloMat);
  cabinHalo.position.y = 2.54;
  cabinGroup.add(cabinHalo);

  // Dual Center-Opening Sliding Doors (Frame + Glass Vision Panel)
  function buildDoorPanel() {
    const doorGroup = new THREE.Group();
    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x2563eb,
      metalness: 0.45,
      roughness: 0.25,
    });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xbfdbfe,
      transparent: true,
      opacity: 0.72,
      roughness: 0.1,
    });
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.14, 2.16, 0.06), glassMat);
    const outerBar = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.18, 0.08), frameMat);
    outerBar.position.x = -0.5;
    const innerBar = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.18, 0.08), frameMat);
    innerBar.position.x = 0.52;
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(1.14, 0.16, 0.08), frameMat);
    topBar.position.y = 1.0;
    const bottomBar = new THREE.Mesh(new THREE.BoxGeometry(1.14, 0.16, 0.08), frameMat);
    bottomBar.position.y = -1.0;
    doorGroup.add(body, outerBar, innerBar, topBar, bottomBar);
    return doorGroup;
  }

  const leftDoor = buildDoorPanel();
  leftDoor.position.set(-0.57, 1.25, 1.12);
  cabinGroup.add(leftDoor);

  const rightDoor = buildDoorPanel();
  rightDoor.rotation.y = Math.PI;
  rightDoor.position.set(0.57, 1.25, 1.12);
  cabinGroup.add(rightDoor);

  // Obstacle IR Laser Beam across doorway threshold
  const beamMat = new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.0 });
  const obstacleBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 2.3, 12), beamMat);
  obstacleBeam.rotation.z = Math.PI / 2;
  obstacleBeam.position.set(0, 0.65, 1.2);
  cabinGroup.add(obstacleBeam);

  // Dual Hoist Cables + Counterweight Cable
  const cableMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.75 });
  const cableL = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 1.0, 8), cableMat);
  const cableR = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 1.0, 8), cableMat);
  const cwCable = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 1.0, 8), cableMat);
  scene.add(cableL, cableR, cwCable);

  // Visual tracking state
  let targetY = 0.0;
  let currentVisualY = 0.0;
  let targetDoor = 0.0;
  let currentVisualDoor = 0.0;
  let prevVisualY = 0.0;

  function setCameraPreset(mode) {
    cameraMode = mode;
    document.querySelectorAll(".cam-presets .chip-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.cam === mode);
    });

    const aspect = Math.max(0.55, container.clientWidth / Math.max(1, container.clientHeight));
    const zoomScale = aspect < 1.15 ? 1.15 / aspect : 1.0;

    if (mode === "iso") {
      camera.position.set(13.2 * zoomScale, 10.0, 18.6 * zoomScale);
      controls.target.set(-1.35, 7.6, 0);
    } else if (mode === "front") {
      camera.position.set(-1.35, 8.0, 22.8 * zoomScale);
      controls.target.set(-1.35, 7.6, 0);
    } else if (mode === "cabin") {
      camera.position.set(5.6, currentVisualY + 2.4, 7.8);
      controls.target.set(-0.4, currentVisualY + 1.35, 0);
    }
    controls.update();
  }

  document.querySelectorAll(".cam-presets .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => setCameraPreset(btn.dataset.cam));
  });
  setCameraPreset("iso");

  let lastFrameTime = performance.now();
  function animate3D(now) {
    requestAnimationFrame(animate3D);
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
    lastFrameTime = now;
    const alpha = 1 - Math.exp(-18 * dt);

    prevVisualY = currentVisualY;
    currentVisualY += (targetY - currentVisualY) * alpha;
    if (Math.abs(targetY - currentVisualY) < 0.0005) currentVisualY = targetY;

    currentVisualDoor += (targetDoor - currentVisualDoor) * alpha;
    if (Math.abs(targetDoor - currentVisualDoor) < 0.0005) currentVisualDoor = targetDoor;

    cabinGroup.position.y = currentVisualY;

    // Slide doors: closed d=0 -> x = ±0.57, open d=1 -> x = ±1.62
    const slideOffset = 0.57 + currentVisualDoor * 1.05;
    leftDoor.position.x = -slideOffset;
    rightDoor.position.x = slideOffset;

    // Dual Hoist Cables from cabin roof (y + 2.55) up to machine room (15.3)
    const roofTop = currentVisualY + 2.55;
    const cableLen = Math.max(0.2, 15.3 - roofTop);
    cableL.scale.set(1, cableLen, 1);
    cableL.position.set(-0.22, roofTop + cableLen / 2, 0);
    cableR.scale.set(1, cableLen, 1);
    cableR.position.set(0.22, roofTop + cableLen / 2, 0);

    // Counterweight moves inversely along rear rails
    const cwY = 12.0 - currentVisualY + 0.95;
    counterweight.position.y = cwY;
    const cwTop = cwY + 0.8;
    const cwLen = Math.max(0.2, 15.3 - cwTop);
    cwCable.scale.set(1, cwLen, 1);
    cwCable.position.set(0, cwTop + cwLen / 2, -1.25);

    // Rotate traction sheave proportionally to cabin elevation
    sheaveGroup.rotation.x = currentVisualY * 1.8;

    // Follow camera smoothly tracks vertical cabin delta while preserving user orbit/zoom
    if (cameraMode === "cabin") {
      const deltaY = currentVisualY - prevVisualY;
      camera.position.y += deltaY;
      controls.target.y += deltaY;
    }

    controls.update();
    renderer.render(scene, camera);
  }
  requestAnimationFrame(animate3D);

  function resizeRenderer() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  }

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(resizeRenderer).observe(container);
  }
  window.addEventListener("resize", resizeRenderer);

  // ---------------------------------------------------------------------------
  // Chart.js Live Graphs (Deep Navy / Electric Blue / Soft Violet Theme)
  // ---------------------------------------------------------------------------
  const commonChartOptions = {
    animation: false,
    responsive: true,
    maintainAspectRatio: false,
    layout: { padding: { top: 2, bottom: 2, left: 2, right: 6 } },
    plugins: {
      legend: {
        display: true,
        labels: { boxWidth: 13, boxHeight: 8, padding: 16, font: { size: 12, weight: "600" }, color: "#334155" },
      },
    },
    scales: {
      x: { ticks: { maxTicksLimit: 7, font: { size: 10.5 }, color: "#64748b" }, grid: { color: "#f1f5f9" } },
      y: { ticks: { font: { size: 10.5 }, color: "#64748b" }, grid: { color: "#e2e8f0" } },
    },
  };

  const chartScroll = document.getElementById("chart-scroll");
  const chartPlot = document.getElementById("chart-plot");
  const chartFollowState = document.getElementById("chart-follow-state");
  const chartLatestButton = document.getElementById("chart-latest");
  const chartPointWidth = 5;
  const chartYAxisWidth = 48;
  const isChartRunning = (snap) => !!snap.cycle_active && !snap.paused;
  let chartWasRunning = false;

  function isChartAtLatest() {
    return chartScroll.scrollLeft + chartScroll.clientWidth >= chartScroll.scrollWidth - 28;
  }

  function updateChartLatestButton() {
    chartLatestButton.classList.toggle("hidden", isChartAtLatest());
  }

  const chartDoor = new Chart(document.getElementById("chart-door"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        { label: "Door d(t)", data: [], borderColor: "#38bdf8", borderWidth: 2.6, pointRadius: 0, tension: 0.18 },
        { label: "Dwell timer x(t) / 3", data: [], borderColor: "#a78bfa", borderWidth: 2.4, borderDash: [7, 4], pointRadius: 0, tension: 0.18 },
        { label: "Waiting calls w(t)", data: [], borderColor: "#34d399", borderWidth: 2.3, stepped: true, pointRadius: 0 },
      ],
    },
    options: {
      ...commonChartOptions,
      plugins: { ...commonChartOptions.plugins, legend: { display: false } },
      interaction: { mode: "index", intersect: false },
      scales: {
        ...commonChartOptions.scales,
        x: {
          ...commonChartOptions.scales.x,
          title: { display: true, text: "Simulation time (s)", color: "#94a3b8", font: { size: 11, weight: "600" } },
          ticks: { ...commonChartOptions.scales.x.ticks, maxTicksLimit: 12, autoSkip: true },
        },
        y: {
          min: 0,
          max: 1.25,
          ticks: { display: false, stepSize: 0.25 },
          afterFit: (scale) => { scale.width = 2; },
        },
      },
    },
  });

  function clearCharts() {
    lastChartTime = -1;
    chartDoor.data.labels = [];
    chartDoor.data.datasets.forEach((d) => (d.data = []));
    chartScroll.scrollLeft = 0;
    chartPlot.style.width = `${Math.max(chartScroll.clientWidth, 1)}px`;
    chartWasRunning = false;
    chartDoor.update("none");
    setChartFollowState("Waiting for a floor call");
    updateChartLatestButton();
  }

  function pushCharts(snap) {
    if (snap.t < lastChartTime) {
      clearCharts();
    }
    if (snap.t === lastChartTime) return;
    lastChartTime = snap.t;

    const wasAtRightEdge = isChartAtLatest();
    const label = `${snap.t.toFixed(1)}s`;
    chartDoor.data.labels.push(label);
    chartDoor.data.datasets[0].data.push(snap.d);
    chartDoor.data.datasets[1].data.push(Math.min(1.25, snap.x / 3.0));
    chartDoor.data.datasets[2].data.push(snap.w);

    if (chartDoor.data.labels.length > MAX_CHART_POINTS) {
      chartDoor.data.labels.shift();
      chartDoor.data.datasets.forEach((d) => d.data.shift());
    }

    const graphWidth = Math.max(chartScroll.clientWidth, chartDoor.data.labels.length * chartPointWidth + chartYAxisWidth);
    chartPlot.style.width = `${graphWidth}px`;
    chartDoor.update("none");

    const running = isChartRunning(snap);
    const runJustStarted = running && !chartWasRunning;
    chartWasRunning = running;
    if (runJustStarted || (wasAtRightEdge && (running || snap.auto_paused))) {
      requestAnimationFrame(() => {
        chartScroll.scrollLeft = chartScroll.scrollWidth;
        updateChartLatestButton();
      });
      if (running) setChartFollowState("Following the elevator run");
    } else if (running) {
      setChartFollowState("History view · scroll to latest");
    } else if (snap.auto_paused && snap.t > 0) {
      setChartFollowState("Run complete · scroll through history");
    } else if (snap.auto_paused) {
      setChartFollowState("Waiting for a floor call");
    } else {
      setChartFollowState("Paused with cabin · scroll through history");
    }
    updateChartLatestButton();
  }

  function setChartFollowState(message) {
    if (chartFollowState.textContent !== message) chartFollowState.textContent = message;
  }

  chartScroll.addEventListener("scroll", () => {
    if (!latestSnapshot) return;
    const atRightEdge = isChartAtLatest();
    updateChartLatestButton();
    if (isChartRunning(latestSnapshot) && atRightEdge) {
      setChartFollowState("Following the elevator run");
    } else if (isChartRunning(latestSnapshot)) {
      setChartFollowState("History view · scroll to latest");
    } else if (latestSnapshot.auto_paused && latestSnapshot.t > 0) {
      setChartFollowState("Run complete · scroll through history");
    } else if (latestSnapshot.auto_paused) {
      setChartFollowState("Waiting for a floor call");
    } else {
      setChartFollowState("Paused with cabin · scroll through history");
    }
  }, { passive: true });

  chartLatestButton.addEventListener("click", () => {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    chartScroll.scrollTo({ left: chartScroll.scrollWidth, behavior: reducedMotion ? "auto" : "smooth" });
  });

  // ---------------------------------------------------------------------------
  // UI Rendering from Authoritative Python Snapshot
  // ---------------------------------------------------------------------------
  function renderSnapshot(snap) {
    const prevT = latestSnapshot ? latestSnapshot.t : 0;
    latestSnapshot = snap;

    // Detect simulation reset
    if (snap.t === 0 && (prevT > 0 || (snap.trace.length === 0 && prevPendingSet.size > 0))) {
      completedFloors.clear();
      prevPendingSet.clear();
    }

    // Track completed floors (previously pending -> arrived / cleared, unless emergency wiped them)
    const currentPending = new Set(snap.pending_calls);
    if (snap.state !== "EMERGENCY") {
      prevPendingSet.forEach((f) => {
        if (!currentPending.has(f) && snap.current_floor === f) {
          completedFloors.add(f);
        }
      });
    } else {
      completedFloors.clear();
    }
    prevPendingSet = currentPending;

    // 3D targets
    targetY = snap.y;
    targetDoor = snap.d;

    // Cabin Payload Plinth visualization
    if (snap.weight_kg > 0) {
      loadPlinth.visible = true;
      const scaleH = Math.max(0.25, Math.min(1.8, snap.weight_kg / 280));
      loadPlinth.scale.set(1, scaleH, 1);
      loadPlinth.position.y = 0.18 + 0.25 * scaleH;
      loadMat.color.setHex(snap.overload_alarm ? 0xef4444 : snap.weight_kg >= 380 ? 0xf59e0b : 0x7c3aed);
    } else {
      loadPlinth.visible = false;
    }

    // Cabin Halo & Interior Lighting
    if (snap.state === "EMERGENCY") {
      haloMat.color.setHex(0xef4444);
      haloMat.emissive.setHex(0xdc2626);
      cabinLight.color.setHex(0xfecaca);
    } else if (snap.overload_alarm) {
      haloMat.color.setHex(0xf59e0b);
      haloMat.emissive.setHex(0xd97706);
      cabinLight.color.setHex(0xfde68a);
    } else if (snap.state === "DOOR OPEN") {
      haloMat.color.setHex(0x10b981);
      haloMat.emissive.setHex(0x059669);
      cabinLight.color.setHex(0xd1fae5);
    } else {
      haloMat.color.setHex(0x3b82f6);
      haloMat.emissive.setHex(0x2563eb);
      cabinLight.color.setHex(0xe0e7ff);
    }

    beamMat.opacity = snap.obstacle_raw || snap.obstacle_delayed ? 0.92 : 0.0;

    // 3D Floor Beacons
    for (let f = 1; f <= NUM_FLOORS; f++) {
      const beacon = floorBeacons[f];
      const isPending = currentPending.has(f);
      const isTarget = snap.target_floor === f;
      const isHere = snap.current_floor === f;
      if (snap.state === "EMERGENCY" && isHere) {
        beacon.material.color.setHex(0xef4444);
        beacon.material.emissive.setHex(0xdc2626);
      } else if (isHere) {
        beacon.material.color.setHex(0x10b981);
        beacon.material.emissive.setHex(0x059669);
      } else if (isTarget) {
        beacon.material.color.setHex(0x3b82f6);
        beacon.material.emissive.setHex(0x2563eb);
      } else if (isPending) {
        beacon.material.color.setHex(0xf59e0b);
        beacon.material.emissive.setHex(0xd97706);
      } else {
        beacon.material.color.setHex(0xcbd5e1);
        beacon.material.emissive.setHex(0x000000);
      }
    }

    // HUD & Topbar
    document.getElementById("hud-time").textContent = `${snap.t.toFixed(1)} s`;
    document.getElementById("hud-y").textContent = `${snap.y.toFixed(2)} m`;
    document.getElementById("hud-d").textContent = snap.d.toFixed(2);
    document.getElementById("hud-x").textContent = `${snap.x.toFixed(1)} s`;
    document.getElementById("hud-w").textContent = String(snap.w);
    document.getElementById("hud-ydot").textContent = `${snap.y_dot.toFixed(1)} m/s`;

    const approxFloor = Math.round(snap.y / FLOOR_HEIGHT) + 1;
    document.getElementById("hud-floor-badge").textContent = snap.current_floor
      ? `F${snap.current_floor}`
      : `~F${approxFloor}`;
    document.getElementById("hud-target-label").textContent = snap.target_floor
      ? `Target: Floor ${snap.target_floor}`
      : "Target: None";
    const dirText =
      snap.direction > 0 ? "▲ Moving UP" : snap.direction < 0 ? "▼ Moving DOWN" : "Stationary";
    document.getElementById("hud-dir-label").textContent = dirText;

    const statePill = document.getElementById("hud-state");
    statePill.textContent = snap.state;
    statePill.className = "state-pill";
    if (snap.state === "EMERGENCY") statePill.classList.add("emergency");
    else if (snap.state === "DOOR OPEN") statePill.classList.add("open");
    else if (snap.state === "MOVING UP / DOWN") statePill.classList.add("moving");

    // Emergency Banners & Main Buttons
    const isEmergency = snap.state === "EMERGENCY";
    document.getElementById("viewport-emergency-banner").classList.toggle("hidden", !isEmergency);
    document.getElementById("telemetry-emergency-alert").classList.toggle("hidden", !isEmergency);
    document.getElementById("btn-estop").classList.toggle("active-estop", isEmergency);
    const eResetBtn = document.getElementById("btn-ereset");
    eResetBtn.disabled = !isEmergency;
    eResetBtn.classList.toggle("ready", isEmergency);

    const pauseButton = document.getElementById("btn-pause");
    pauseButton.textContent = snap.auto_paused ? "Waiting for call" : snap.paused ? "Resume" : "Pause";
    pauseButton.disabled = !!snap.auto_paused;
    pauseButton.title = snap.auto_paused ? "Select a floor to start the next run" : "Pause or resume the simulation";
    document.getElementById("mode-select").value = snap.paused && !snap.auto_paused ? "manual" : "realtime";
    document.getElementById("speed-select").value = String(snap.speed);

    // AI Monitoring & CPS Loop Readout (100% real simulation values, full readable text)
    const aiPredEl = document.getElementById("ai-prediction-text");
    if (snap.state === "EMERGENCY") {
      aiPredEl.textContent = "Priority-1 Emergency · Motion halted";
    } else if (snap.overload_alarm) {
      aiPredEl.textContent = `Overload (${snap.weight_sampled} kg) · Hold doors open`;
    } else if (snap.state === "MOVING UP / DOWN" && snap.target_floor) {
      const targetY_m = (snap.target_floor - 1) * FLOOR_HEIGHT;
      const eta = Math.abs(targetY_m - snap.y).toFixed(1);
      const dirWord = snap.direction > 0 ? "Ascending" : "Descending";
      aiPredEl.textContent = `${dirWord} to Floor ${snap.target_floor} · ETA ${eta} s`;
    } else if (snap.state === "DOOR OPEN") {
      const rem = Math.max(0, 3.0 - snap.x).toFixed(1);
      aiPredEl.textContent = `Dwell at Floor ${snap.current_floor || approxFloor} · Closing in ${rem} s`;
    } else if (snap.state === "DOOR OPENING" || snap.state === "DOOR CLOSING") {
      aiPredEl.textContent = `${snap.state === "DOOR OPENING" ? "Opening" : "Closing"} doors at Floor ${snap.current_floor || approxFloor}`;
    } else {
      aiPredEl.textContent = `Idle at Floor ${snap.current_floor || approxFloor} · Awaiting call`;
    }

    const irStatus = snap.obstacle_delayed
      ? "IR Blocked"
      : snap.obstacle_raw
        ? "IR Pending"
        : "IR Clear";
    document.getElementById("sense-readout").textContent =
      `y_ADC = ${snap.y_sampled.toFixed(2)} m · Weight = ${snap.weight_sampled} kg · ${irStatus}`;
    const dirLabel =
      snap.direction > 0 ? "UP (+1)" : snap.direction < 0 ? "DOWN (-1)" : "Stationary (0)";
    document.getElementById("compute-readout").textContent =
      `Target: ${snap.target_floor ? "Floor " + snap.target_floor : "None"} · Direction: ${dirLabel}`;
    document.getElementById("act-readout").textContent =
      `ẏ = ${snap.y_dot.toFixed(1)} m/s · ḋ = ${snap.d_dot.toFixed(1)} /s · ẋ = ${snap.x_dot.toFixed(1)} /s`;
    document.getElementById("feedback-readout").textContent =
      `Waiting w(t) = ${snap.w} · ${snap.overload_alarm ? "OVERLOAD ALARM ACTIVE" : "Normal operation"}`;

    // Compute exact SCAN serving priority order for queued floors
    const scanOrder = [];
    if (snap.pending_calls.length) {
      const remaining = [...snap.pending_calls];
      if (snap.target_floor && remaining.includes(snap.target_floor)) {
        scanOrder.push(snap.target_floor);
        remaining.splice(remaining.indexOf(snap.target_floor), 1);
      }
      const dir = snap.direction !== 0 ? snap.direction : 1;
      const ahead = remaining
        .filter((f) => (dir >= 0 ? (f - 1) * FLOOR_HEIGHT >= snap.y : (f - 1) * FLOOR_HEIGHT <= snap.y))
        .sort((a, b) => (dir >= 0 ? a - b : b - a));
      const behind = remaining
        .filter((f) => !ahead.includes(f))
        .sort((a, b) => (dir >= 0 ? b - a : a - b));
      scanOrder.push(...ahead, ...behind);
    }
    const scanBadge = document.getElementById("scan-order-badge");
    if (scanBadge) {
      scanBadge.textContent = scanOrder.length
        ? `Order: ${scanOrder.map((f) => "F" + f).join(" → ")}`
        : "Queue: Empty";
    }

    // Update 5-Floor Selection Matrix (Selected vs Active vs Completed vs Current + Priority #)
    for (let f = 1; f <= NUM_FLOORS; f++) {
      const unit = floorCards[f];
      const tag = document.getElementById(`floor-tag-${f}`);
      const isCurrent = snap.current_floor === f;
      const isDoorCycleAtFloor =
        isCurrent && ["DOOR OPENING", "DOOR OPEN", "DOOR CLOSING"].includes(snap.state);
      const isActive = snap.target_floor === f || isDoorCycleAtFloor;
      const isQueued = currentPending.has(f) && !isActive;
      const isDone = completedFloors.has(f) && !isQueued && !isActive && !isCurrent;
      const rankIdx = scanOrder.indexOf(f);

      unit.classList.toggle("is-current", isCurrent && !isActive);
      unit.classList.toggle("is-active", isActive);
      unit.classList.toggle("is-queued", isQueued);
      unit.classList.toggle("is-completed", isDone);

      if (isActive) tag.textContent = rankIdx === 0 ? "#1 ACTIVE" : "ACTIVE";
      else if (isQueued) tag.textContent = rankIdx >= 0 ? `#${rankIdx + 1} QUEUED` : "QUEUED";
      else if (isCurrent) tag.textContent = "HERE";
      else if (isDone) tag.textContent = "DONE";
      else tag.textContent = "IDLE";
    }

    document.querySelectorAll(".cabin-btn").forEach((b) => {
      b.classList.toggle("active", snap.cabin_calls.includes(Number(b.dataset.floor)));
    });
    document.querySelectorAll(".call-btn").forEach((b) => {
      const f = Number(b.dataset.floor);
      const src = b.dataset.source;
      const active =
        src === "hall_up" ? snap.hall_up_calls.includes(f) : snap.hall_down_calls.includes(f);
      b.classList.toggle("active", active);
    });

    // Sensors UI
    const weightSlider = document.getElementById("weight-slider");
    if (document.activeElement !== weightSlider) {
      weightSlider.value = String(snap.weight_kg);
    }
    const overloadBadge = document.getElementById("overload-badge");
    if (snap.overload_alarm) {
      overloadBadge.textContent = `${snap.weight_kg} kg · OVERLOAD ALARM!`;
      overloadBadge.className = "badge badge-danger";
    } else if (snap.weight_kg >= 380) {
      overloadBadge.textContent = `${snap.weight_kg} kg · Hysteresis Band`;
      overloadBadge.className = "badge badge-warn";
    } else {
      overloadBadge.textContent = `${snap.weight_kg} kg · Normal`;
      overloadBadge.className = "badge badge-ok";
    }

    const obsBadge = document.getElementById("obstacle-badge");
    const obsBtn = document.getElementById("btn-obstacle");
    obsBtn.textContent = snap.obstacle_raw ? "Clear Obstacle" : "Trigger Obstacle";
    if (snap.obstacle_raw && !snap.obstacle_delayed) {
      obsBadge.textContent = "Triggered (In Latency Delay…)";
      obsBadge.className = "badge badge-warn";
    } else if (snap.obstacle_delayed) {
      obsBadge.textContent = "Obstacle Detected!";
      obsBadge.className = "badge badge-danger";
    } else {
      obsBadge.textContent = "Clear";
      obsBadge.className = "badge badge-ok";
    }

    const latSlider = document.getElementById("latency-slider");
    if (document.activeElement !== latSlider) {
      latSlider.value = String(snap.obstacle_latency_s);
    }
    document.getElementById("latency-value").textContent = `${snap.obstacle_latency_s.toFixed(1)} s`;

    // Invariants
    const inv = snap.invariants;
    setInvCard("inv-1", "inv-status-1", inv.cabin_moves_only_door_closed);
    setInvCard("inv-2", "inv-status-2", inv.door_opens_only_at_floor);
    setInvCard("inv-3", "inv-status-3", inv.no_motion_on_overload);
    setInvCard("inv-4", "inv-status-4", inv.position_within_bounds);

    // Execution Trace
    const traceKey = JSON.stringify(snap.trace);
    if (traceKey !== lastTraceKey) {
      lastTraceKey = traceKey;
      const tbody = document.getElementById("trace-body");
      if (!snap.trace.length) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-row">No transitions yet — request a floor.</td></tr>`;
      } else {
        tbody.innerHTML = [...snap.trace]
          .reverse()
          .map(
            (tr) => `
          <tr>
            <td><strong>${tr.t.toFixed(1)}</strong></td>
            <td>${tr.from_state} → <strong>${tr.to_state}</strong></td>
            <td>${tr.guard}</td>
            <td>${tr.y.toFixed(1)}m</td>
            <td>${tr.d.toFixed(2)}</td>
          </tr>`
          )
          .join("");
      }
    }

    pushCharts(snap);
  }

  function setInvCard(id, statusId, ok) {
    const el = document.getElementById(id);
    el.classList.toggle("ok", ok);
    el.classList.toggle("fail", !ok);
    const pill = document.getElementById(statusId);
    if (pill) pill.textContent = ok ? "SAFE" : "VIOLATION";
  }

  // ---------------------------------------------------------------------------
  // WebSocket Connection & Command Wiring
  // ---------------------------------------------------------------------------
  function sendCommand(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function connectWS() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    const wsBadge = document.getElementById("ws-status");

    ws.onopen = () => {
      wsBadge.textContent = "● Live";
      wsBadge.classList.add("connected");
    };

    ws.onmessage = (evt) => {
      const snap = JSON.parse(evt.data);
      renderSnapshot(snap);
    };

    ws.onclose = () => {
      wsBadge.textContent = "● Offline";
      wsBadge.classList.remove("connected");
      setTimeout(connectWS, 1200);
    };
  }
  connectWS();

  // Topbar & Mode/Speed Listeners
  document.getElementById("btn-pause").addEventListener("click", () => sendCommand({ action: "toggle_pause" }));
  document.getElementById("btn-step").addEventListener("click", () => sendCommand({ action: "step_once" }));
  document.getElementById("mode-select").addEventListener("change", (e) => {
    sendCommand({ action: "set_mode", mode: e.target.value });
  });
  document.getElementById("speed-select").addEventListener("change", (e) => {
    sendCommand({ action: "set_speed", speed: Number(e.target.value) });
  });

  // Main Controls (Emergency Stop, Clear Emergency, Reset Simulation)
  document.getElementById("btn-estop").addEventListener("click", () => sendCommand({ action: "emergency_stop" }));
  document.getElementById("btn-ereset").addEventListener("click", () => sendCommand({ action: "emergency_reset" }));
  document.getElementById("btn-reset-sim").addEventListener("click", () => {
    completedFloors.clear();
    prevPendingSet.clear();
    clearCharts();
    sendCommand({ action: "reset_sim" });
  });

  // Sensors Listeners
  document.getElementById("weight-slider").addEventListener("input", (e) => {
    sendCommand({ action: "set_weight", kg: Number(e.target.value) });
  });

  document.querySelectorAll(".quick-weights .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => sendCommand({ action: "set_weight", kg: Number(btn.dataset.weight) }));
  });

  document.getElementById("btn-obstacle").addEventListener("click", () => {
    const next = !(latestSnapshot && latestSnapshot.obstacle_raw);
    sendCommand({ action: "set_obstacle", active: next });
  });

  document.getElementById("latency-slider").addEventListener("input", (e) => {
    sendCommand({ action: "set_latency", seconds: Number(e.target.value) });
  });

  // Persistent Telemetry View Tabs (All / Charts / Trace)
  const chartsPanel = document.getElementById("charts-panel");
  const tracePanel = document.getElementById("trace-panel");
  const telemetryTabs = document.getElementById("telemetry-tabs");

  function setTelemetryView(view) {
    telemetryTabs.querySelectorAll(".chip-btn").forEach((btn) => {
      const isSelected = btn.dataset.view === view;
      btn.classList.toggle("active", isSelected);
      btn.setAttribute("aria-selected", String(isSelected));
    });
    chartsPanel.classList.toggle("hidden", view === "trace");
    tracePanel.classList.toggle("hidden", view === "charts");

    if (view === "all" || view === "charts") {
      requestAnimationFrame(() => {
        chartPlot.style.width = `${Math.max(chartScroll.clientWidth, chartDoor.data.labels.length * chartPointWidth + chartYAxisWidth)}px`;
        chartDoor.resize();
      });
    }
  }

  telemetryTabs.addEventListener("click", (e) => {
    const btn = e.target.closest(".chip-btn");
    if (!btn || !btn.dataset.view) return;
    setTelemetryView(btn.dataset.view);
  });

  // Formal 5-Tuple & Determinism Modal
  const modal = document.getElementById("formal-modal");
  document.getElementById("btn-formal-modal").addEventListener("click", async () => {
    modal.classList.remove("hidden");
    document.getElementById("btn-close-modal").focus();
    try {
      const res = await fetch("/api/formal-model");
      const data = await res.json();
      const ft = data.five_tuple;
      const dc = data.determinism_comparison;
      document.getElementById("formal-content").innerHTML = `
        <div class="formal-block">
          <h3>5-Tuple Formal Definition</h3>
          <p><strong>Initial State (q₀):</strong> ${ft["initialState (q0)"]}</p>
          <p><strong>States (Q):</strong> ${ft["States (Q)"].join(" · ")}</p>
          <p><strong>Inputs (Σ):</strong> ${ft["Inputs (Sigma)"].join(", ")}</p>
          <p><strong>Outputs:</strong> ${ft["Outputs"].join(", ")}</p>
        </div>
        <div class="formal-block">
          <h3>Invariants &amp; Safety Rules</h3>
          <ul>${ft["Invariants"].map((item) => `<li>${item}</li>`).join("")}</ul>
        </div>
        <div class="formal-block">
          <h3>Determinism vs. Nondeterminism (Chapter 3, Exercise 4)</h3>
          <p><strong>Deterministic Controller:</strong> ${dc.deterministic_rule}</p>
          <p><strong>Nondeterministic Comparison:</strong> ${dc.nondeterministic_counterexample}</p>
        </div>
      `;
    } catch (err) {
      document.getElementById("formal-content").textContent = `Failed to load model: ${err}`;
    }
  });

  const closeFormalModal = () => {
    modal.classList.add("hidden");
    document.getElementById("btn-formal-modal").focus();
  };
  document.getElementById("btn-close-modal").addEventListener("click", closeFormalModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeFormalModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.classList.contains("hidden")) closeFormalModal();
  });

  // ---------------------------------------------------------------------------
  // System-Wide Dark / Light Mode Synchronization (UI + 3D Scene + Charts)
  // ---------------------------------------------------------------------------
  const themeToggleBtn = document.getElementById("btn-theme-toggle");

  function applyTheme(theme) {
    const isDark = theme === "dark";
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("cps-theme", theme);
    } catch (_) {}

    if (themeToggleBtn) {
      themeToggleBtn.textContent = isDark ? "Light" : "Dark";
      themeToggleBtn.setAttribute("aria-label", isDark ? "Switch to Light Mode" : "Switch to Dark Mode");
    }

    // Sync 3D Scene colors & lighting
    scene.fog.color.setHex(isDark ? 0x070b14 : 0xeae4d8);
    studioFloorMat.color.setHex(isDark ? 0x0c1426 : 0xe6dfd1);
    lightGrid.visible = !isDark;
    darkGrid.visible = isDark;
    plinthTrimMat.color.setHex(isDark ? 0x162033 : 0x1e293b);
    podiumMat.color.setHex(isDark ? 0x1e293b : 0xfcfaf5);
    podiumRimMat.color.setHex(isDark ? 0x475569 : 0x94a3b8);
    stepMat.color.setHex(isDark ? 0x334155 : 0xebe6db);
    slabMat.color.setHex(isDark ? 0x475569 : 0xfcfaf5);
    railMat.color.setHex(isDark ? 0x475569 : 0x1e293b);
    capMat.color.setHex(isDark ? 0x334155 : 0xf7f4ec);
    machineRoofMat.color.setHex(isDark ? 0x475569 : 0x0f172a);
    glassShaftMat.opacity = isDark ? 0.22 : 0.16;
    facadeGlassMat.opacity = isDark ? 0.28 : 0.24;
    accentStripMat.emissiveIntensity = isDark ? 1.2 : 0.55;
    bollardCapMat.emissiveIntensity = isDark ? 1.25 : 0.7;
    hemiLight.groundColor.setHex(isDark ? 0x0f172a : 0xcbd5e1);
    hemiLight.intensity = isDark ? 0.85 : 0.96;
    rimLight.intensity = isDark ? 0.65 : 0.25;
    floorSpriteUpdaters.forEach((draw) => draw(isDark));

    // Sync Chart.js colors
    const tickColor = isDark ? "#94a3b8" : "#52657a";
    const gridColor = isDark ? "rgba(148, 163, 184, 0.12)" : "#e2e8f0";
    const xGridColor = isDark ? "rgba(148, 163, 184, 0.08)" : "#f1f5f9";
    const legendColor = isDark ? "#cbd5e1" : "#334155";

    chartDoor.data.datasets[0].borderColor = isDark ? "#38bdf8" : "#0369a1";
    chartDoor.data.datasets[1].borderColor = isDark ? "#a78bfa" : "#6d28d9";
    chartDoor.data.datasets[2].borderColor = isDark ? "#34d399" : "#047857";
    document.documentElement.style.setProperty("--chart-door", isDark ? "#38bdf8" : "#0369a1");
    document.documentElement.style.setProperty("--chart-dwell", isDark ? "#a78bfa" : "#6d28d9");
    document.documentElement.style.setProperty("--chart-waiting", isDark ? "#34d399" : "#047857");
    chartDoor.options.plugins.legend.labels.color = legendColor;
    chartDoor.options.scales.x.ticks.color = tickColor;
    chartDoor.options.scales.x.grid.color = xGridColor;
    chartDoor.options.scales.y.ticks.color = tickColor;
    chartDoor.options.scales.y.grid.color = gridColor;
    chartDoor.update("none");
  }

  const savedTheme = (() => {
    try {
      return localStorage.getItem("cps-theme") || "dark";
    } catch (_) {
      return "dark";
    }
  })();
  applyTheme(savedTheme);

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme") || "dark";
      applyTheme(current === "dark" ? "light" : "dark");
    });
  }
})();
