/**
 * Corea - Interactive WebGL 3D Glowing Orb
 * Inspired by the React Bits Orb background component (https://reactbits.dev/backgrounds/orb).
 * 
 * Features:
 * - High performance WebGL raymarched / noise-displaced organic 3D sphere
 * - 3D Simplex noise distortion creates liquid / organic surface motion
 * - Iridescent Fresnel rim lighting and atmospheric outer glow
 * - Inertial mouse tracking & smooth cursor parallax
 * - Fully local, zero external dependencies (Manifest V3 CSP compliant)
 */

export class OrbBackground {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!this.gl) {
      console.warn('WebGL not supported for Orb background.');
      return;
    }

    this.options = {
      hue: options.hue !== undefined ? options.hue : 160.0, // Emerald / teal hue base
      speed: options.speed !== undefined ? options.speed : 0.6,
      noiseDensity: options.noiseDensity !== undefined ? options.noiseDensity : 1.8,
      noiseStrength: options.noiseStrength !== undefined ? options.noiseStrength : 0.35,
      glowStrength: options.glowStrength !== undefined ? options.glowStrength : 1.2,
      baseRadius: options.baseRadius !== undefined ? options.baseRadius : 0.48,
      interactive: options.interactive !== undefined ? options.interactive : true,
      ambient: options.ambient !== undefined ? options.ambient : false, // subtle ambient mode for dashboard
      ...options
    };

    this.mouse = { x: 0.0, y: 0.0, targetX: 0.0, targetY: 0.0 };
    this.time = 0.0;
    this.animationFrameId = null;
    this.boundResize = this.resize.bind(this);
    this.boundMouseMove = this.onMouseMove.bind(this);

    this.init();
  }

  init() {
    const gl = this.gl;

    const vsSource = `
      attribute vec2 a_position;
      void main() {
        gl_Position = vec4(a_position, 0.0, 1.0);
      }
    `;

    const fsSource = `
      precision highp float;

      uniform vec2 u_resolution;
      uniform float u_time;
      uniform vec2 u_mouse;
      uniform float u_hue;
      uniform float u_noise_density;
      uniform float u_noise_strength;
      uniform float u_glow_strength;
      uniform float u_base_radius;
      uniform float u_ambient;

      // 3D Simplex-like noise helper functions
      vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
      vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
      vec4 permute(vec4 x) { return mod289(((x * 34.0) + 1.0) * x); }
      vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }

      float snoise(vec3 v) {
        const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
        const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);

        vec3 i  = floor(v + dot(v, C.yyy));
        vec3 x0 = v - i + dot(i, C.xxx);

        vec3 g = step(x0.yzx, x0.xyz);
        vec3 l = 1.0 - g;
        vec3 i1 = min(g.xyz, l.zxy);
        vec3 i2 = max(g.xyz, l.zxy);

        vec3 x1 = x0 - i1 + C.xxx;
        vec3 x2 = x0 - i2 + C.yyy;
        vec3 x3 = x0 - D.yyy;

        i = mod289(i);
        vec4 p = permute(permute(permute(
                  i.z + vec4(0.0, i1.z, i2.z, 1.0))
                + i.y + vec4(0.0, i1.y, i2.y, 1.0))
                + i.x + vec4(0.0, i1.x, i2.x, 1.0));

        float n_ = 0.142857142857;
        vec3  ns = n_ * D.wyz - D.xzx;

        vec4 j = p - 49.0 * floor(p * ns.z * ns.z);

        vec4 x_ = floor(j * ns.z);
        vec4 y_ = floor(j - 7.0 * x_);

        vec4 x = x_ *ns.x + ns.yyyy;
        vec4 y = y_ *ns.x + ns.yyyy;
        vec4 h = 1.0 - abs(x) - abs(y);

        vec4 b0 = vec4(x.xy, y.xy);
        vec4 b1 = vec4(x.zw, y.zw);

        vec4 s0 = floor(b0) * 2.0 + 1.0;
        vec4 s1 = floor(b1) * 2.0 + 1.0;
        vec4 sh = -step(h, vec4(0.0));

        vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
        vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;

        vec3 p0 = vec3(a0.xy, h.x);
        vec3 p1 = vec3(a0.zw, h.y);
        vec3 p2 = vec3(a1.xy, h.z);
        vec3 p3 = vec3(a1.zw, h.w);

        vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
        p0 *= norm.x;
        p1 *= norm.y;
        p2 *= norm.z;
        p3 *= norm.w;

        vec4 m = max(0.6 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
        m = m * m;
        return 42.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
      }

      // Convert HSL to RGB
      vec3 hsl2rgb(vec3 c) {
        vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
        return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
      }

      void main() {
        // Normalized coordinate centered around (0,0)
        vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / min(u_resolution.x, u_resolution.y);

        // Responsive offset: orb center moves slightly toward mouse
        vec2 orbCenter = u_mouse * 0.18;
        if (u_ambient > 0.5) {
          // If in subtle ambient mode, shift orb slightly off-center to top-right
          orbCenter += vec2(0.35, 0.2);
        }
        vec2 p = uv - orbCenter;
        float dist = length(p);

        // Ray projection onto virtual sphere
        float r = u_base_radius;
        float z = 0.0;
        vec3 sphereNormal = vec3(0.0);
        float sphereMask = 0.0;

        if (dist < r) {
          z = sqrt(r * r - dist * dist);
          sphereNormal = normalize(vec3(p.x, p.y, z));
          sphereMask = 1.0;
        }

        // Spherical coordinates & noise sampling
        vec3 noiseCoords = vec3(p.x * u_noise_density, p.y * u_noise_density, z * u_noise_density);
        noiseCoords += vec3(u_time * 0.22, u_time * 0.16, u_time * 0.28);
        noiseCoords += vec3(u_mouse.x * 0.5, u_mouse.y * 0.5, 0.0);

        float n = snoise(noiseCoords);
        float n2 = snoise(noiseCoords * 2.2 + vec3(4.2, 1.8, 0.7));
        float combinedNoise = n * 0.65 + n2 * 0.35;

        // Modulate radius with organic noise boundary
        float displacedRadius = r + combinedNoise * u_noise_strength * r;
        float edgeSmooth = smoothstep(displacedRadius + 0.03, displacedRadius - 0.03, dist);

        // Color palettes (Harmonious Teal/Cyan/Emerald + Iridescent Violet/Electric Blue)
        float baseH = mod(u_hue / 360.0 + combinedNoise * 0.14, 1.0);
        vec3 coreColor = hsl2rgb(vec3(baseH, 0.85, 0.52));
        vec3 accentColor = hsl2rgb(vec3(mod(baseH + 0.35, 1.0), 0.9, 0.62));
        vec3 deepColor = hsl2rgb(vec3(mod(baseH - 0.1, 1.0), 0.75, 0.18));

        // Shading & Fresnel rim lighting on the sphere
        float fresnel = 0.0;
        if (dist < displacedRadius) {
          float localDist = dist / displacedRadius;
          float virtualZ = sqrt(max(0.0, 1.0 - localDist * localDist));
          fresnel = pow(1.0 - virtualZ, 2.8);
        }

        // Internal organic volumetric light
        float internalLight = clamp(0.5 + 0.5 * combinedNoise, 0.0, 1.0);
        vec3 surfaceColor = mix(deepColor, coreColor, internalLight);
        surfaceColor = mix(surfaceColor, accentColor, fresnel * 0.85);

        // Atmospheric outer glow (Gaussian falloff)
        float glowDist = max(0.0, dist - displacedRadius * 0.82);
        float glowFactor = exp(-glowDist * (4.2 / max(0.1, u_glow_strength)));
        vec3 glowColor = mix(coreColor, accentColor, 0.45) * glowFactor * (1.1 * u_glow_strength);

        // Ambient vignette / dark backdrop blend
        vec3 finalColor = glowColor * 0.75;
        if (edgeSmooth > 0.001) {
          finalColor = mix(finalColor, surfaceColor + glowColor * 0.4, edgeSmooth);
        }

        // Subdued brightness in ambient mode so it doesn't distract
        if (u_ambient > 0.5) {
          finalColor *= 0.65;
        }

        // Subtle film grain
        float grain = (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * 0.015;
        finalColor += grain;

        // Alpha calculation: transparent in deep black areas, glowing elsewhere
        float alpha = clamp(length(finalColor) * 1.5, 0.0, 0.95);
        if (u_ambient > 0.5) {
          alpha *= 0.8;
        }

        gl_FragColor = vec4(finalColor, alpha);
      }
    `;

    const vertexShader = this.compileShader(gl.VERTEX_SHADER, vsSource);
    const fragmentShader = this.compileShader(gl.FRAGMENT_SHADER, fsSource);
    if (!vertexShader || !fragmentShader) return;

    this.program = gl.createProgram();
    gl.attachShader(this.program, vertexShader);
    gl.attachShader(this.program, fragmentShader);
    gl.linkProgram(this.program);

    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
      console.error('Shader program error:', gl.getProgramInfoLog(this.program));
      return;
    }

    // Fullscreen quad buffer
    this.positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    const positions = new Float32Array([
      -1.0, -1.0,
       1.0, -1.0,
      -1.0,  1.0,
      -1.0,  1.0,
       1.0, -1.0,
       1.0,  1.0
    ]);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);

    // Uniform locations
    this.uLocations = {
      position: gl.getAttribLocation(this.program, 'a_position'),
      resolution: gl.getUniformLocation(this.program, 'u_resolution'),
      time: gl.getUniformLocation(this.program, 'u_time'),
      mouse: gl.getUniformLocation(this.program, 'u_mouse'),
      hue: gl.getUniformLocation(this.program, 'u_hue'),
      noiseDensity: gl.getUniformLocation(this.program, 'u_noise_density'),
      noiseStrength: gl.getUniformLocation(this.program, 'u_noise_strength'),
      glowStrength: gl.getUniformLocation(this.program, 'u_glow_strength'),
      baseRadius: gl.getUniformLocation(this.program, 'u_base_radius'),
      ambient: gl.getUniformLocation(this.program, 'u_ambient')
    };

    // Events
    window.addEventListener('resize', this.boundResize);
    if (this.options.interactive) {
      window.addEventListener('mousemove', this.boundMouseMove);
    }

    this.resize();
    this.start();
  }

  compileShader(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('Shader compile error:', gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  onMouseMove(e) {
    const x = (e.clientX / window.innerWidth) * 2 - 1;
    const y = -((e.clientY / window.innerHeight) * 2 - 1);
    this.mouse.targetX = x;
    this.mouse.targetY = y;
  }

  resize() {
    if (!this.canvas || !this.gl) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;

    if (this.canvas.width !== Math.floor(width * dpr) || this.canvas.height !== Math.floor(height * dpr)) {
      this.canvas.width = Math.floor(width * dpr);
      this.canvas.height = Math.floor(height * dpr);
      this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  start() {
    if (this.animationFrameId) return;

    let lastTime = performance.now();

    const loop = (now) => {
      const dt = (now - lastTime) * 0.001;
      lastTime = now;

      this.time += dt * this.options.speed;

      // Smooth lerp mouse tracking
      const lerp = 0.05;
      this.mouse.x += (this.mouse.targetX - this.mouse.x) * lerp;
      this.mouse.y += (this.mouse.targetY - this.mouse.y) * lerp;

      this.render();
      this.animationFrameId = requestAnimationFrame(loop);
    };

    this.animationFrameId = requestAnimationFrame(loop);
  }

  render() {
    const gl = this.gl;
    if (!gl || !this.program) return;

    gl.useProgram(this.program);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.enableVertexAttribArray(this.uLocations.position);
    gl.vertexAttribPointer(this.uLocations.position, 2, gl.FLOAT, false, 0, 0);

    gl.uniform2f(this.uLocations.resolution, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.uLocations.time, this.time);
    gl.uniform2f(this.uLocations.mouse, this.mouse.x, this.mouse.y);
    gl.uniform1f(this.uLocations.hue, this.options.hue);
    gl.uniform1f(this.uLocations.noiseDensity, this.options.noiseDensity);
    gl.uniform1f(this.uLocations.noiseStrength, this.options.noiseStrength);
    gl.uniform1f(this.uLocations.glowStrength, this.options.glowStrength);
    gl.uniform1f(this.uLocations.baseRadius, this.options.baseRadius);
    gl.uniform1f(this.uLocations.ambient, this.options.ambient ? 1.0 : 0.0);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  destroy() {
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    window.removeEventListener('resize', this.boundResize);
    window.removeEventListener('mousemove', this.boundMouseMove);
  }
}
