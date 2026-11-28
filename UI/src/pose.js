const NOSE_TIP = 1;
const CHIN = 152;
const LEFT_EYE_OUTER = 33;
const RIGHT_EYE_OUTER = 263;
const MOUTH_LEFT = 61;
const MOUTH_RIGHT = 291;
const UPPER_LIP = 13;
const LOWER_LIP = 14;

const MODEL_POINTS_3D = [
  [0.0, 0.0, 0.0],
  [0.0, -63.6, -12.5],
  [-43.3, 32.7, -26.0],
  [43.3, 32.7, -26.0],
  [-28.9, -28.9, -24.1],
  [28.9, -28.9, -24.1],
];

function hypot3(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = (a[2] || 0) - (b[2] || 0);
  return Math.hypot(dx, dy, dz);
}

function rotationMatrixToEuler(R) {
  const sy = Math.hypot(R[0][0], R[1][0]);
  const singular = sy < 1e-6;
  let pitch;
  let yaw;
  let roll;
  if (!singular) {
    pitch = Math.atan2(-R[2][0], sy);
    yaw = Math.atan2(R[1][0], R[0][0]);
    roll = Math.atan2(R[2][1], R[2][2]);
  } else {
    pitch = Math.atan2(-R[2][0], sy);
    yaw = 0;
    roll = Math.atan2(-R[1][2], R[1][1]);
  }
  return {
    yaw: (yaw * 180) / Math.PI,
    pitch: (pitch * 180) / Math.PI,
    roll: (roll * 180) / Math.PI,
  };
}

function rodrigues(rvec) {
  const [rx, ry, rz] = rvec;
  const theta = Math.hypot(rx, ry, rz);
  if (theta < 1e-12) {
    return [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
  }
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const kx = rx / theta;
  const ky = ry / theta;
  const kz = rz / theta;
  const ic = 1 - c;
  return [
    [c + kx * kx * ic, kx * ky * ic - kz * s, kx * kz * ic + ky * s],
    [ky * kx * ic + kz * s, c + ky * ky * ic, ky * kz * ic - kx * s],
    [kz * kx * ic - ky * s, kz * ky * ic + kx * s, c + kz * kz * ic],
  ];
}

function projectPoint(p, R, t, f, cx, cy) {
  const x = R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + t[0];
  const y = R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + t[1];
  const z = R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + t[2];
  if (Math.abs(z) < 1e-9) return [cx, cy];
  return [(f * x) / z + cx, (f * y) / z + cy];
}

/**
 * Lightweight iterative PnP (same 6-point model as the Python script).
 * Good enough to drive the original degree thresholds.
 */
export function estimateHeadPose(landmarks, frameW, frameH) {
  const imagePoints = [
    [landmarks[NOSE_TIP].x * frameW, landmarks[NOSE_TIP].y * frameH],
    [landmarks[CHIN].x * frameW, landmarks[CHIN].y * frameH],
    [landmarks[LEFT_EYE_OUTER].x * frameW, landmarks[LEFT_EYE_OUTER].y * frameH],
    [landmarks[RIGHT_EYE_OUTER].x * frameW, landmarks[RIGHT_EYE_OUTER].y * frameH],
    [landmarks[MOUTH_LEFT].x * frameW, landmarks[MOUTH_LEFT].y * frameH],
    [landmarks[MOUTH_RIGHT].x * frameW, landmarks[MOUTH_RIGHT].y * frameH],
  ];

  const f = frameW;
  const cx = frameW / 2;
  const cy = frameH / 2;

  const rvec = [0, 0, 0];
  const tvec = [0, 0, 500];
  const eps = 1e-3;

  for (let iter = 0; iter < 12; iter += 1) {
    const R = rodrigues(rvec);
    const params = [...rvec, ...tvec];
    const residuals = [];
    for (let i = 0; i < 6; i += 1) {
      const [u, v] = projectPoint(MODEL_POINTS_3D[i], R, tvec, f, cx, cy);
      residuals.push(imagePoints[i][0] - u, imagePoints[i][1] - v);
    }

    const J = [];
    for (let p = 0; p < 6; p += 1) {
      const col = new Array(12).fill(0);
      const saved = params[p];
      params[p] = saved + eps;
      const Rp = rodrigues(params.slice(0, 3));
      const tp = params.slice(3);
      for (let i = 0; i < 6; i += 1) {
        const [u1, v1] = projectPoint(MODEL_POINTS_3D[i], Rp, tp, f, cx, cy);
        const [u0, v0] = projectPoint(
          MODEL_POINTS_3D[i],
          rodrigues(rvec),
          tvec,
          f,
          cx,
          cy,
        );
        col[i * 2] = (u0 - u1) / eps;
        col[i * 2 + 1] = (v0 - v1) / eps;
      }
      params[p] = saved;
      J.push(col);
    }

    const JTJ = Array.from({ length: 6 }, () => new Array(6).fill(0));
    const JTr = new Array(6).fill(0);
    for (let p = 0; p < 6; p += 1) {
      for (let q = 0; q < 6; q += 1) {
        let s = 0;
        for (let k = 0; k < 12; k += 1) s += J[p][k] * J[q][k];
        JTJ[p][q] = s;
      }
      let sr = 0;
      for (let k = 0; k < 12; k += 1) sr += J[p][k] * residuals[k];
      JTr[p] = sr;
    }
    for (let p = 0; p < 6; p += 1) JTJ[p][p] += 1e-3;

    const delta = solve6(JTJ, JTr);
    if (!delta) break;
    for (let i = 0; i < 3; i += 1) rvec[i] += delta[i];
    for (let i = 0; i < 3; i += 1) tvec[i] += delta[i + 3];
  }

  return rotationMatrixToEuler(rodrigues(rvec));
}

function solve6(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  const n = 6;
  for (let i = 0; i < n; i += 1) {
    let maxRow = i;
    for (let r = i + 1; r < n; r += 1) {
      if (Math.abs(M[r][i]) > Math.abs(M[maxRow][i])) maxRow = r;
    }
    [M[i], M[maxRow]] = [M[maxRow], M[i]];
    const piv = M[i][i];
    if (Math.abs(piv) < 1e-12) return null;
    for (let c = i; c <= n; c += 1) M[i][c] /= piv;
    for (let r = 0; r < n; r += 1) {
      if (r === i) continue;
      const f = M[r][i];
      for (let c = i; c <= n; c += 1) M[r][c] -= f * M[i][c];
    }
  }
  return M.map((row) => row[n]);
}

export function mouthAspectRatio(landmarks) {
  const upper = [landmarks[UPPER_LIP].x, landmarks[UPPER_LIP].y];
  const lower = [landmarks[LOWER_LIP].x, landmarks[LOWER_LIP].y];
  const left = [landmarks[MOUTH_LEFT].x, landmarks[MOUTH_LEFT].y];
  const right = [landmarks[MOUTH_RIGHT].x, landmarks[MOUTH_RIGHT].y];
  const vertical = hypot3(upper, lower);
  const horizontal = hypot3(left, right);
  if (horizontal < 1e-6) return 0;
  return vertical / horizontal;
}

export function estimateGaze(landmarks, cfg) {
  if (!landmarks || landmarks.length < 478) {
    return { horizontal: 0.5, vertical: 0.5, lookingAway: false, rLeft: 0.5, rRight: 0.5, vLeft: 0.5, vRight: 0.5 };
  }

  const lowThresh = cfg?.gazeAwayThreshLow ?? 0.32;
  const highThresh = cfg?.gazeAwayThreshHigh ?? 0.68;

  // Left eye (user's left, right in image)
  const outerLeft = landmarks[263];
  const innerLeft = landmarks[362];
  const irisLeft = landmarks[473];
  const topLeft = landmarks[386];
  const bottomLeft = landmarks[374];

  // Right eye (user's right, left in image)
  const outerRight = landmarks[33];
  const innerRight = landmarks[133];
  const irisRight = landmarks[468];
  const topRight = landmarks[159];
  const bottomRight = landmarks[145];

  const wLeft = outerLeft.x - innerLeft.x;
  const wRight = innerRight.x - outerRight.x;

  let rLeft = 0.5;
  let rRight = 0.5;

  if (Math.abs(wLeft) > 1e-6) {
    rLeft = (irisLeft.x - innerLeft.x) / wLeft;
  }
  if (Math.abs(wRight) > 1e-6) {
    rRight = (irisRight.x - outerRight.x) / wRight;
  }

  const hGaze = (rLeft + rRight) / 2;

  const hLeft = bottomLeft.y - topLeft.y;
  const hRight = bottomRight.y - topRight.y;
  let vLeft = 0.5;
  let vRight = 0.5;

  if (Math.abs(hLeft) > 1e-6) {
    vLeft = (irisLeft.y - topLeft.y) / hLeft;
  }
  if (Math.abs(hRight) > 1e-6) {
    vRight = (irisRight.y - topRight.y) / hRight;
  }

  const vGaze = (vLeft + vRight) / 2;

  // Determine if looking away (both eyes consistently shift to one side)
  const lookingLeft = rLeft < lowThresh && rRight < lowThresh;
  const lookingRight = rLeft > highThresh && rRight > highThresh;
  const lookingAway = lookingLeft || lookingRight;

  return {
    horizontal: hGaze,
    vertical: vGaze,
    lookingAway,
    rLeft,
    rRight,
    vLeft,
    vRight,
  };
}

export { hypot3 };
