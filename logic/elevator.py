"""Cyber-Physical System (CPS) Smart Elevator Hybrid Automaton.

Implements a 5-floor (0 m to 12 m) elevator as a deterministic Hybrid Automaton
with continuous dynamics (y, d, x), Analog-to-Digital (A/D) sampling, optional
obstacle sensor latency, two-state overload hysteresis (400 kg / 380 kg),
SCAN target scheduling, 5-tuple formal specification, execution trace logging,
and runtime safety invariant verification.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from enum import Enum
from typing import Any


# Physical & timing constants
FLOOR_HEIGHT: float = 3.0        # meters per floor
NUM_FLOORS: int = 5              # floors 1..5 -> 0, 3, 6, 9, 12 m
Y_MIN: float = 0.0
Y_MAX: float = 12.0
CABIN_SPEED: float = 1.0         # m/s
DOOR_SPEED: float = 0.5          # opening units/s (2 s for 0 <-> 1)
DOOR_DWELL_TIME: float = 3.0     # minimum seconds in DOOR OPEN
DT: float = 0.1                  # 10 Hz simulation step (1 decisecond)

# Hysteresis thresholds (kg)
OVERLOAD_HIGH: float = 400.0
OVERLOAD_LOW: float = 380.0

# Exact integer fixed-point scaling to prevent IEEE-754 drift at 0.1 s steps
TICKS_PER_SEC: int = 10
FLOOR_HEIGHT_DM: int = 30        # 3.0 m = 30 decimeters
Y_MIN_DM: int = 0
Y_MAX_DM: int = 120              # 12.0 m = 120 decimeters
DOOR_STEPS: int = 20             # 1.0 / (0.5 * 0.1) = 20 steps (0.05 per step)
DWELL_TICKS: int = 30            # 3.0 s * 10 ticks/s

# A/D quantization parameters
ADC_POS_STEP_M: float = 0.05     # 5 cm digital encoder resolution
ADC_WEIGHT_STEP_KG: float = 1.0  # 1 kg digital load-cell resolution


class ElevatorState(str, Enum):
    """Six discrete locations of the elevator Hybrid Automaton."""

    IDLE = "IDLE"
    MOVING = "MOVING UP / DOWN"
    DOOR_OPENING = "DOOR OPENING"
    DOOR_OPEN = "DOOR OPEN"
    DOOR_CLOSING = "DOOR CLOSING"
    EMERGENCY = "EMERGENCY"


@dataclass
class TraceEntry:
    """Single discrete transition recorded in the execution trace."""

    t: float
    from_state: str
    to_state: str
    guard: str
    y: float
    d: float
    x: float
    weight_kg: float
    w: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "t": self.t,
            "from_state": self.from_state,
            "to_state": self.to_state,
            "guard": self.guard,
            "y": self.y,
            "d": self.d,
            "x": self.x,
            "weight_kg": self.weight_kg,
            "w": self.w,
        }


@dataclass
class ElevatorCPS:
    """Deterministic Hybrid Automaton simulator for a 5-floor Smart Elevator."""

    obstacle_latency_s: float = 0.0
    max_trace_len: int = 250

    # Discrete & fixed-point continuous state
    state: ElevatorState = ElevatorState.IDLE
    _tick_count: int = 0
    _y_dm: int = 0               # 0..120 dm (0.0..12.0 m)
    _d_steps: int = 0            # 0..20 (0.0..1.0)
    _x_ticks: int = 0            # ticks in DOOR_OPEN (0.1 s each)
    _direction: int = 0          # -1, 0, +1
    _last_scan_dir: int = 1      # remembered SCAN direction (+1 up, -1 down)
    _target_floor: int | None = None
    _emergency_recovering: bool = False

    # Call registers (Extended FSM state variables)
    cabin_calls: set[int] = field(default_factory=set)
    hall_up_calls: set[int] = field(default_factory=set)
    hall_down_calls: set[int] = field(default_factory=set)

    # Physical inputs & sensors
    weight_kg: float = 0.0
    overload_alarm: bool = False
    obstacle_raw: bool = False
    obstacle_delayed: bool = False
    _obstacle_queue: deque[bool] = field(default_factory=deque)

    # Asynchronous command flags (Priority 1 stop, Priority 2 reset)
    _stop_pending: bool = False
    _reset_pending: bool = False

    # Last computed derivatives (for telemetry and invariant checks)
    _y_dot: float = 0.0
    _d_dot: float = 0.0
    _x_dot: float = 0.0

    # Execution trace
    trace: list[TraceEntry] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._sync_latency_queue()
        self._update_derivatives()

    # ------------------------------------------------------------------
    # Public properties (continuous & sampled signals)
    # ------------------------------------------------------------------
    @property
    def t(self) -> float:
        return round(self._tick_count / TICKS_PER_SEC, 1)

    @property
    def y(self) -> float:
        return round(self._y_dm / 10.0, 2)

    @property
    def d(self) -> float:
        return round(self._d_steps / DOOR_STEPS, 2)

    @property
    def x(self) -> float:
        return round(self._x_ticks / TICKS_PER_SEC, 1)

    @property
    def w(self) -> int:
        """Derived waiting indicator w(t): 1 while waiting in DOOR OPEN, else 0."""
        return 1 if self.state == ElevatorState.DOOR_OPEN else 0

    @property
    def y_sampled(self) -> float:
        """Analog -> Digital quantized cabin position reading."""
        return round(round(self.y / ADC_POS_STEP_M) * ADC_POS_STEP_M, 2)

    @property
    def weight_sampled(self) -> float:
        """Analog -> Digital quantized load-cell weight reading."""
        return round(round(self.weight_kg / ADC_WEIGHT_STEP_KG) * ADC_WEIGHT_STEP_KG, 1)

    @property
    def direction(self) -> int:
        return self._direction

    @property
    def target_floor(self) -> int | None:
        return self._target_floor

    @property
    def all_pending_floors(self) -> set[int]:
        return self.cabin_calls | self.hall_up_calls | self.hall_down_calls

    # ------------------------------------------------------------------
    # Input actions (from UI or test harness)
    # ------------------------------------------------------------------
    def call_floor(self, floor: int, source: str = "cabin") -> None:
        """Register a cabin or hall request for floors 1..5."""
        if not 1 <= floor <= NUM_FLOORS:
            raise ValueError(f"Floor must be between 1 and {NUM_FLOORS}, got {floor}")
        if self.state == ElevatorState.EMERGENCY:
            return
        if source == "hall_up":
            self.hall_up_calls.add(floor)
        elif source == "hall_down":
            self.hall_down_calls.add(floor)
        else:
            self.cabin_calls.add(floor)

    def set_weight(self, kg: float) -> None:
        """Set cabin load in kg and update hysteresis overload detector."""
        self.weight_kg = max(0.0, float(kg))
        self._update_overload_hysteresis()

    def set_obstacle(self, active: bool) -> None:
        """Set raw door infrared obstacle sensor state."""
        self.obstacle_raw = bool(active)
        if self._latency_ticks() == 0:
            self.obstacle_delayed = self.obstacle_raw

    def set_latency(self, seconds: float) -> None:
        """Configure obstacle sensor communication latency (0.0 to 2.0 s)."""
        clamped = max(0.0, min(2.0, float(seconds)))
        self.obstacle_latency_s = round(clamped, 1)
        self._sync_latency_queue()

    def emergency_stop(self) -> None:
        """Trigger Priority-1 emergency stop input."""
        self._stop_pending = True

    def emergency_reset(self) -> None:
        """Trigger emergency recovery reset input."""
        if self.state == ElevatorState.EMERGENCY:
            self._reset_pending = True

    def apply_immediate_commands(self) -> None:
        """Apply pending priority stop/reset transitions immediately without advancing time."""
        if self._stop_pending or (self.state == ElevatorState.EMERGENCY and self._reset_pending):
            self._compute_pre_act()
            self._update_derivatives()

    def reset_simulation(self) -> None:
        """Reset full CPS simulation back to initial state at Floor 1."""
        self.state = ElevatorState.IDLE
        self._tick_count = 0
        self._y_dm = 0
        self._d_steps = 0
        self._x_ticks = 0
        self._direction = 0
        self._last_scan_dir = 1
        self._target_floor = None
        self._emergency_recovering = False
        self.cabin_calls.clear()
        self.hall_up_calls.clear()
        self.hall_down_calls.clear()
        self.weight_kg = 0.0
        self.overload_alarm = False
        self.obstacle_raw = False
        self.obstacle_delayed = False
        self.obstacle_latency_s = 0.0
        self._stop_pending = False
        self._reset_pending = False
        self.trace.clear()
        self._sync_latency_queue()
        self._update_derivatives()

    # ------------------------------------------------------------------
    # Simulation step: Sense -> Compute -> Act -> Feedback
    # ------------------------------------------------------------------
    def step(self) -> dict[str, Any]:
        """Advance the CPS simulation by one DT = 0.1 s step."""
        # 1. SENSE: A/D readings, sensor latency queue, hysteresis state
        self._sense()

        # 2. COMPUTE (pre-integration): prioritized discrete transitions
        self._compute_pre_act()
        self._update_derivatives()

        # 3. ACT: continuous dynamics integration over DT = 0.1 s
        self._act()

        # Advance discrete time counter
        self._tick_count += 1

        # 4. FEEDBACK (post-integration boundary transitions at exact ticks)
        self._compute_post_act()
        self._update_derivatives()

        # Verify formal safety invariants
        invariants = self.check_safety_invariants()
        if not invariants["all_ok"]:
            raise AssertionError(f"CPS safety invariant violated at t={self.t}: {invariants}")

        return self.get_snapshot()

    def _latency_ticks(self) -> int:
        return int(round(self.obstacle_latency_s * TICKS_PER_SEC))

    def _sync_latency_queue(self) -> None:
        n = self._latency_ticks()
        self._obstacle_queue = deque([self.obstacle_raw] * n, maxlen=max(1, n))
        if n == 0:
            self.obstacle_delayed = self.obstacle_raw

    def _sense(self) -> None:
        self._update_overload_hysteresis()
        n = self._latency_ticks()
        if n == 0:
            self.obstacle_delayed = self.obstacle_raw
        else:
            if len(self._obstacle_queue) < n:
                while len(self._obstacle_queue) < n:
                    self._obstacle_queue.appendleft(self.obstacle_raw)
            self.obstacle_delayed = self._obstacle_queue.popleft()
            self._obstacle_queue.append(self.obstacle_raw)

    def _update_overload_hysteresis(self) -> None:
        """Two-state hysteresis (Chapter 3 Exercise 1): >400 trips, <380 clears."""
        w_val = self.weight_sampled
        if not self.overload_alarm and w_val > OVERLOAD_HIGH:
            self.overload_alarm = True
        elif self.overload_alarm and w_val < OVERLOAD_LOW:
            self.overload_alarm = False

    def _transition(self, to_state: ElevatorState, guard: str) -> None:
        if self.state == to_state:
            return
        from_state = self.state
        self.state = to_state
        entry = TraceEntry(
            t=self.t,
            from_state=from_state.value,
            to_state=to_state.value,
            guard=guard,
            y=self.y,
            d=self.d,
            x=self.x,
            weight_kg=self.weight_sampled,
            w=self.w,
        )
        self.trace.append(entry)
        if len(self.trace) > self.max_trace_len:
            self.trace = self.trace[-self.max_trace_len :]

    @staticmethod
    def _floor_to_dm(floor: int) -> int:
        return (floor - 1) * FLOOR_HEIGHT_DM

    def _current_floor_if_aligned(self) -> int | None:
        if self._y_dm % FLOOR_HEIGHT_DM == 0:
            return (self._y_dm // FLOOR_HEIGHT_DM) + 1
        return None

    def _nearest_floor(self) -> int:
        best_floor = 1
        best_dist = abs(self._y_dm - 0)
        for floor in range(2, NUM_FLOORS + 1):
            dist = abs(self._y_dm - self._floor_to_dm(floor))
            if dist < best_dist:
                best_dist = dist
                best_floor = floor
        return best_floor

    def _clear_calls_at(self, floor: int) -> None:
        self.cabin_calls.discard(floor)
        self.hall_up_calls.discard(floor)
        self.hall_down_calls.discard(floor)

    def _select_target_scan(self) -> int | None:
        """Deterministic SCAN scheduler: finish requests ahead, then reverse."""
        pending = self.all_pending_floors
        if not pending:
            return None

        # Check if aligned at a requested floor while idle/closing
        aligned_floor = self._current_floor_if_aligned()
        if (
            self.state in (ElevatorState.IDLE, ElevatorState.DOOR_CLOSING)
            and aligned_floor is not None
            and aligned_floor in pending
        ):
            return aligned_floor

        scan_dir = self._direction if self._direction != 0 else self._last_scan_dir

        if scan_dir >= 0:
            ahead = [
                f for f in pending if self._floor_to_dm(f) >= self._y_dm
            ]
            if ahead:
                return min(ahead)
            behind = [
                f for f in pending if self._floor_to_dm(f) < self._y_dm
            ]
            if behind:
                return max(behind)
        else:
            ahead = [
                f for f in pending if self._floor_to_dm(f) <= self._y_dm
            ]
            if ahead:
                return max(ahead)
            behind = [
                f for f in pending if self._floor_to_dm(f) > self._y_dm
            ]
            if behind:
                return min(behind)

        return None

    def _compute_pre_act(self) -> None:
        # Priority 1: Emergency stop pre-empts any state (Timed Automata Ex. 2)
        if self._stop_pending:
            self._stop_pending = False
            if self.state != ElevatorState.EMERGENCY:
                self.cabin_calls.clear()
                self.hall_up_calls.clear()
                self.hall_down_calls.clear()
                self._target_floor = None
                self._direction = 0
                self._emergency_recovering = False
                self._transition(ElevatorState.EMERGENCY, "stop (priority 1)")
            return

        # Priority 2: Reset from EMERGENCY
        if self.state == ElevatorState.EMERGENCY:
            if self._reset_pending:
                self._reset_pending = False
                aligned = self._current_floor_if_aligned()
                if aligned is not None:
                    self._direction = 0
                    self._target_floor = None
                    self._emergency_recovering = False
                    if self._d_steps > 0:
                        self._transition(
                            ElevatorState.DOOR_CLOSING,
                            "reset [at floor, close doors]",
                        )
                    else:
                        self._transition(ElevatorState.IDLE, "reset [at floor]")
                else:
                    nearest = self._nearest_floor()
                    self._target_floor = nearest
                    target_dm = self._floor_to_dm(nearest)
                    self._direction = 1 if target_dm > self._y_dm else -1
                    self._last_scan_dir = self._direction
                    self._emergency_recovering = True
                    self._transition(
                        ElevatorState.MOVING,
                        f"reset [recover to F{nearest}]",
                    )
            return

        # Priority 3: Normal state guards
        if self.state == ElevatorState.IDLE:
            target = self._select_target_scan()
            self._target_floor = target
            if target is None:
                self._direction = 0
                return

            target_dm = self._floor_to_dm(target)
            if target_dm == self._y_dm:
                if self._d_steps < DOOR_STEPS:
                    self._direction = 0
                    self._transition(
                        ElevatorState.DOOR_OPENING,
                        f"call at this floor (F{target})",
                    )
            elif self._d_steps == 0 and not self.overload_alarm:
                self._direction = 1 if target_dm > self._y_dm else -1
                self._last_scan_dir = self._direction
                self._transition(
                    ElevatorState.MOVING,
                    f"new target F{target} [d=0, !overload]",
                )

        elif self.state == ElevatorState.MOVING:
            if not self._emergency_recovering:
                target = self._select_target_scan()
                if target is not None:
                    self._target_floor = target
                    target_dm = self._floor_to_dm(target)
                    if target_dm > self._y_dm:
                        self._direction = 1
                        self._last_scan_dir = 1
                    elif target_dm < self._y_dm:
                        self._direction = -1
                        self._last_scan_dir = -1

        elif self.state == ElevatorState.DOOR_OPEN:
            # Invariant: (x <= 3) or overload_alarm. Leave when x >= 3 and !overload.
            if self._x_ticks >= DWELL_TICKS and not self.overload_alarm:
                self._transition(
                    ElevatorState.DOOR_CLOSING,
                    "x >= 3 s and !overload",
                )

        elif self.state == ElevatorState.DOOR_CLOSING:
            if self.obstacle_delayed or self.overload_alarm:
                reason = (
                    "obstacle & overload"
                    if (self.obstacle_delayed and self.overload_alarm)
                    else ("obstacle" if self.obstacle_delayed else "overload")
                )
                self._transition(ElevatorState.DOOR_OPENING, reason)

    def _act(self) -> None:
        if self.state == ElevatorState.MOVING:
            # Safety invariant #3: never move when overloaded
            if not self.overload_alarm and self._target_floor is not None:
                target_dm = self._floor_to_dm(self._target_floor)
                next_dm = self._y_dm + self._direction
                if (self._direction > 0 and next_dm >= target_dm) or (
                    self._direction < 0 and next_dm <= target_dm
                ):
                    self._y_dm = target_dm
                else:
                    self._y_dm = max(Y_MIN_DM, min(Y_MAX_DM, next_dm))
        elif self.state == ElevatorState.DOOR_OPENING:
            self._d_steps = min(DOOR_STEPS, self._d_steps + 1)
        elif self.state == ElevatorState.DOOR_OPEN:
            self._x_ticks += 1
        elif self.state == ElevatorState.DOOR_CLOSING:
            self._d_steps = max(0, self._d_steps - 1)

    def _compute_post_act(self) -> None:
        if self.state == ElevatorState.MOVING and self._target_floor is not None:
            target_dm = self._floor_to_dm(self._target_floor)
            if self._y_dm == target_dm:
                arrived_floor = self._target_floor
                self._clear_calls_at(arrived_floor)
                self._target_floor = None
                self._emergency_recovering = False
                self._transition(
                    ElevatorState.DOOR_OPENING,
                    f"arrived at F{arrived_floor}",
                )

        elif self.state == ElevatorState.DOOR_OPENING:
            if self._d_steps == DOOR_STEPS:
                aligned = self._current_floor_if_aligned()
                if aligned is not None:
                    self._clear_calls_at(aligned)
                self._x_ticks = 0
                self._transition(ElevatorState.DOOR_OPEN, "d = 1 / x := 0")

        elif self.state == ElevatorState.DOOR_OPEN:
            if self._x_ticks >= DWELL_TICKS and not self.overload_alarm:
                self._transition(
                    ElevatorState.DOOR_CLOSING,
                    "x >= 3 s and !overload",
                )

        elif self.state == ElevatorState.DOOR_CLOSING:
            if self._d_steps == 0:
                target = self._select_target_scan()
                self._target_floor = target
                if target is not None and not self.overload_alarm:
                    target_dm = self._floor_to_dm(target)
                    if target_dm == self._y_dm:
                        self._transition(
                            ElevatorState.DOOR_OPENING,
                            f"d = 0, call at F{target}",
                        )
                    else:
                        self._direction = 1 if target_dm > self._y_dm else -1
                        self._last_scan_dir = self._direction
                        self._transition(
                            ElevatorState.MOVING,
                            f"d = 0, more calls (F{target})",
                        )
                else:
                    self._direction = 0
                    self._transition(ElevatorState.IDLE, "d = 0, no calls")

    def _update_derivatives(self) -> None:
        if self.state == ElevatorState.MOVING and not self.overload_alarm:
            self._y_dot = float(self._direction)
        else:
            self._y_dot = 0.0

        if self.state == ElevatorState.DOOR_OPENING:
            self._d_dot = DOOR_SPEED
        elif self.state == ElevatorState.DOOR_CLOSING:
            self._d_dot = -DOOR_SPEED
        else:
            self._d_dot = 0.0

        self._x_dot = 1.0 if self.state == ElevatorState.DOOR_OPEN else 0.0

    # ------------------------------------------------------------------
    # Safety invariants & formal CPS metadata
    # ------------------------------------------------------------------
    def check_safety_invariants(self) -> dict[str, bool]:
        """Evaluate the 4 formal CPS safety invariants."""
        cabin_moves_only_door_closed = (self._y_dot == 0.0) or (self._d_steps == 0)
        door_opens_only_at_floor = (self._d_steps == 0) or (
            self._y_dm % FLOOR_HEIGHT_DM == 0
        )
        no_motion_on_overload = (not self.overload_alarm) or (self._y_dot == 0.0)
        position_within_bounds = Y_MIN_DM <= self._y_dm <= Y_MAX_DM
        all_ok = (
            cabin_moves_only_door_closed
            and door_opens_only_at_floor
            and no_motion_on_overload
            and position_within_bounds
        )
        return {
            "cabin_moves_only_door_closed": cabin_moves_only_door_closed,
            "door_opens_only_at_floor": door_opens_only_at_floor,
            "no_motion_on_overload": no_motion_on_overload,
            "position_within_bounds": position_within_bounds,
            "all_ok": all_ok,
        }

    @staticmethod
    def get_formal_model() -> dict[str, Any]:
        """Return formal 5-tuple & Hybrid Automaton specification (Chapter 3)."""
        return {
            "five_tuple": {
                "States (Q)": [s.value for s in ElevatorState],
                "Inputs (Sigma)": [
                    "call(f in 1..5)",
                    "weight_kg(w in R>=0)",
                    "obstacle in {0, 1}",
                    "stop (priority 1)",
                    "reset",
                ],
                "Outputs": [
                    "y(t) in [0, 12] m",
                    "d(t) in [0, 1]",
                    "x(t) >= 0 s",
                    "w(t) in {0, 1} (waiting indicator)",
                    "overload_alarm in {0, 1}",
                ],
                "initialState (q0)": ElevatorState.IDLE.value,
                "Invariants": [
                    "DOOR OPEN: (x <= 3) OR overload_alarm",
                    "Safety 1: y_dot != 0 => d == 0",
                    "Safety 2: d > 0 => y in {0, 3, 6, 9, 12}",
                    "Safety 3: overload_alarm => y_dot == 0",
                    "Safety 4: 0 <= y <= 12",
                ],
            },
            "determinism_comparison": {
                "deterministic_rule": (
                    "Priority order (stop > reset > state guards) + SCAN direction "
                    "ensures at most one transition is enabled at any (state, inputs)."
                ),
                "nondeterministic_counterexample": (
                    "If cabin at F3 receives simultaneous calls at F1 and F5 without "
                    "a SCAN / tie-break rule, both IDLE->MOVING(UP) and IDLE->MOVING(DOWN) "
                    "are enabled, creating a branching computation tree (like Ch.3 Ex.4c)."
                ),
            },
        }

    def get_snapshot(self) -> dict[str, Any]:
        """Serializable state snapshot streamed to the frontend via WebSocket."""
        invariants = self.check_safety_invariants()
        return {
            "t": self.t,
            "state": self.state.value,
            "y": self.y,
            "y_sampled": self.y_sampled,
            "y_dot": self._y_dot,
            "d": self.d,
            "d_dot": self._d_dot,
            "x": self.x,
            "x_dot": self._x_dot,
            "w": self.w,
            "weight_kg": self.weight_kg,
            "weight_sampled": self.weight_sampled,
            "overload_alarm": self.overload_alarm,
            "obstacle_raw": self.obstacle_raw,
            "obstacle_delayed": self.obstacle_delayed,
            "obstacle_latency_s": self.obstacle_latency_s,
            "direction": self._direction,
            "target_floor": self._target_floor,
            "current_floor": self._current_floor_if_aligned(),
            "cabin_calls": sorted(self.cabin_calls),
            "hall_up_calls": sorted(self.hall_up_calls),
            "hall_down_calls": sorted(self.hall_down_calls),
            "pending_calls": sorted(self.all_pending_floors),
            "invariants": invariants,
            "trace": [entry.to_dict() for entry in self.trace[-30:]],
        }
