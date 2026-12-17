import { EngineConfig } from "./utils/EngineConfig";
import { ToolMode } from "./systems/InputSystem";

export interface PlaygroundStats {
  fps: number;
  entities: number;
  awake: number;
  sleeping: number;
  collisions: number;
  paused: boolean;
}

interface UIHandlers {
  onReload: () => void;
  onSceneChange: (scene: string) => void;
  onToolChange: (tool: ToolMode) => void;
  onPauseToggle: () => void;
  onStep: () => void;
  onClearBodies: () => void;
  onMaterialChange: () => void;
}

export interface UIController {
  updateStats: (stats: PlaygroundStats) => void;
  setActiveTool: (tool: ToolMode) => void;
  syncControls: () => void;
}

export function initializeUI(handlers: UIHandlers): UIController {
  const bindInput = (id: string, callback: (input: HTMLInputElement) => void, eventName = "input") => {
    const input = document.getElementById(id) as HTMLInputElement | null;
    input?.addEventListener(eventName, () => callback(input));
  };

  const bindButton = (id: string, callback: () => void) => {
    document.getElementById(id)?.addEventListener("click", callback);
  };

  const panel = document.querySelector(".panel");
  const togglePanelBtn = document.getElementById("toggle-panel");
  const debugToggleBtn = document.getElementById("debug-toggle");
  const playPauseBtn = document.getElementById("play-pause");
  const toolButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-tool]"));

  const setPanelOpen = (open: boolean) => {
    panel?.classList.toggle("hidden", !open);
    togglePanelBtn?.classList.toggle("active", open);
  };

  const setDebugEnabled = (enabled: boolean) => {
    EngineConfig.debug.enabled = enabled;
    document.body.classList.toggle("debug", enabled);
    debugToggleBtn?.classList.toggle("active", enabled);
  };

  const setActiveTool = (tool: ToolMode) => {
    for (const btn of toolButtons) {
      btn.classList.toggle("active", btn.dataset.tool === tool);
    }
    document.body.dataset.tool = tool;
  };

  togglePanelBtn?.addEventListener("click", () => {
    const isHidden = panel?.classList.contains("hidden") ?? true;
    setPanelOpen(isHidden);
  });

  document.getElementById("close-panel")?.addEventListener("click", () => {
    setPanelOpen(false);
  });

  debugToggleBtn?.addEventListener("click", () => {
    setDebugEnabled(!EngineConfig.debug.enabled);
  });

  for (const btn of toolButtons) {
    btn.addEventListener("click", () => {
      const tool = btn.dataset.tool as ToolMode | undefined;
      if (!tool) return;
      setActiveTool(tool);
      handlers.onToolChange(tool);
    });
  }

  bindInput("show-vel", (input) => (EngineConfig.debug.showVelocity = input.checked), "change");
  bindInput("show-aabb", (input) => (EngineConfig.debug.showBoundingBox = input.checked), "change");
  bindInput("show-contacts", (input) => (EngineConfig.debug.showContacts = input.checked), "change");
  bindInput("show-normals", (input) => (EngineConfig.debug.showNormals = input.checked), "change");
  bindInput("show-grid", (input) => (EngineConfig.debug.showGrid = input.checked), "change");
  bindInput("show-sleeping", (input) => (EngineConfig.debug.showSleeping = input.checked), "change");

  bindInput("solver-slider", (input) => {
    EngineConfig.physics.solverIterations = parseInt(input.value, 10);
    setText("solver-val", input.value);
  });

  bindInput("gravity-slider", (input) => {
    EngineConfig.physics.gravityY = parseInt(input.value, 10);
    setText("gravity-val", input.value);
  });

  bindInput("friction-slider", (input) => {
    EngineConfig.physics.friction = parseInt(input.value, 10) / 100;
    setText("friction-val", EngineConfig.physics.friction.toFixed(2));
    handlers.onMaterialChange();
  });

  bindInput("bounce-slider", (input) => {
    EngineConfig.physics.bounce = parseInt(input.value, 10) / 100;
    setText("bounce-val", EngineConfig.physics.bounce.toFixed(2));
    handlers.onMaterialChange();
  });

  bindInput("timescale-slider", (input) => {
    EngineConfig.simulation.timeScale = parseInt(input.value, 10) / 100;
    setText("timescale-val", `${EngineConfig.simulation.timeScale.toFixed(2)}x`);
  });

  const sceneSelect = document.getElementById("scene-select") as HTMLSelectElement | null;
  sceneSelect?.addEventListener("change", () => handlers.onSceneChange(sceneSelect.value));

  bindButton("play-pause", handlers.onPauseToggle);
  bindButton("step", handlers.onStep);
  bindButton("reload", handlers.onReload);
  bindButton("clear-bodies", handlers.onClearBodies);

  window.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
      return;
    }

    const toolMap: Record<string, ToolMode> = {
      "1": "grab",
      "2": "box",
      "3": "circle",
      "4": "ramp",
      "5": "blast",
    };

    if (toolMap[event.key]) {
      const tool = toolMap[event.key];
      setActiveTool(tool);
      handlers.onToolChange(tool);
      return;
    }

    if (event.code === "Space") {
      event.preventDefault();
      handlers.onPauseToggle();
    } else if (event.key === "s" || event.key === "S" || event.key === ".") {
      handlers.onStep();
    } else if (event.key === "r" || event.key === "R") {
      handlers.onReload();
    } else if (event.key === "d" || event.key === "D") {
      setDebugEnabled(!EngineConfig.debug.enabled);
    }
  });

  const syncControls = () => {
    if (sceneSelect && sceneSelect.value !== EngineConfig.world.scene) {
      sceneSelect.value = EngineConfig.world.scene;
    }
    setInputValue("gravity-slider", EngineConfig.physics.gravityY.toString());
    setText("gravity-val", EngineConfig.physics.gravityY.toString());
    setInputValue("solver-slider", EngineConfig.physics.solverIterations.toString());
    setText("solver-val", EngineConfig.physics.solverIterations.toString());
    setInputValue("friction-slider", Math.round(EngineConfig.physics.friction * 100).toString());
    setText("friction-val", EngineConfig.physics.friction.toFixed(2));
    setInputValue("bounce-slider", Math.round(EngineConfig.physics.bounce * 100).toString());
    setText("bounce-val", EngineConfig.physics.bounce.toFixed(2));
    setInputValue("timescale-slider", Math.round(EngineConfig.simulation.timeScale * 100).toString());
    setText("timescale-val", `${EngineConfig.simulation.timeScale.toFixed(2)}x`);
  };

  syncControls();
  setActiveTool("grab");
  setDebugEnabled(EngineConfig.debug.enabled);

  return {
    setActiveTool,
    syncControls,
    updateStats: (stats: PlaygroundStats) => {
      setText("fps", stats.fps.toString());
      setText("awake-count", stats.awake.toString());
      setText("sleep-count", stats.sleeping.toString());
      setText("collision-count", stats.collisions.toString());
      setText("entity-count", stats.entities.toString());
      if (playPauseBtn) {
        playPauseBtn.textContent = stats.paused ? "Play" : "Pause";
        playPauseBtn.classList.toggle("active", stats.paused);
      }
    },
  };
}

function setInputValue(id: string, value: string): void {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (input) input.value = value;
}

function setText(id: string, value: string): void {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
}
