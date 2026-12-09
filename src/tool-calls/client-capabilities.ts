import type { ClientCapabilities as AcpClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import {
  AIR_DIFF_PATCH_CAPABILITY,
  AIR_PLAN_FILE_CAPABILITY,
  AIR_RAW_INPUT_RENDERING_CAPABILITY,
  AIR_VIEWED_FILE_TEXT_CAPABILITY,
  clientSupportsAirCapability,
  isAirClient,
} from "../air-extension.js";

/**
 * The client choices that decide the shape of a tool call report.
 *
 * The agent reads them once from `initialize.clientCapabilities`. The public
 * `toAcpNotifications` functions take the ACP capabilities and read them on
 * each call. The {@link AcpToolCallRenderer} reads nothing else, so one object
 * holds every capability choice of a tool call report.
 */
export class ClientCapabilities {
  constructor(
    /** The client renders a terminal from `_meta.terminal_info`, `terminal_output`, and `terminal_exit`. */
    readonly terminalOutput: boolean = false,
    /** The client appends `_meta.terminal_output_delta` instead of `terminal_output` chunks. */
    readonly terminalOutputDelta: boolean = false,
    /** The client accepts an exact git patch in a diff (`jetbrains.air` `diffPatch`). */
    readonly diffPatch: boolean = false,
    /** The capabilities that only JetBrains AIR declares. */
    readonly air: AirCapabilities = NO_AIR,
    /**
     * The client speaks ACP v2. Its diffs carry structured `changes` and an
     * optional git patch, which a v1 diff cannot express. Only the v2 core
     * (`src/v2/`) sets this, never the capabilities that a client
     * sends. A v2 client also takes the terminal extension (`terminalOutput`),
     * which the v2 core sends as display terminals.
     */
    readonly v2: boolean = false,
  ) {}

  static from(
    capabilities: AcpClientCapabilities | null | undefined,
    { v2 = false }: { v2?: boolean } = {},
  ): ClientCapabilities {
    const meta = capabilities?._meta;
    const terminalOutputDelta = meta?.["terminal_output_delta"] === true;
    return new ClientCapabilities(
      v2 || terminalOutputDelta || meta?.["terminal_output"] === true,
      terminalOutputDelta,
      clientSupportsAirCapability(capabilities, AIR_DIFF_PATCH_CAPABILITY),
      {
        client: isAirClient(capabilities),
        rawInputRendering: clientSupportsAirCapability(
          capabilities,
          AIR_RAW_INPUT_RENDERING_CAPABILITY,
        ),
        planFile: clientSupportsAirCapability(capabilities, AIR_PLAN_FILE_CAPABILITY),
        viewedFileText: clientSupportsAirCapability(capabilities, AIR_VIEWED_FILE_TEXT_CAPABILITY),
      },
      v2,
    );
  }
}

/** The capabilities of JetBrains AIR, read from `_meta.jetbrains.air`. */
export interface AirCapabilities {
  /**
   * The client declared `_meta.jetbrains.air`. Only then does a report follow
   * the tool call contract of `docs/air-extensions.md`. Every other client
   * gets the fields of the upstream adapter, and only the unchanged fields of
   * an update are left out.
   */
  readonly client: boolean;
  /**
   * AIR renders `rawInput` itself. A tool call report for AIR then carries no
   * display copy of the input in `content`.
   */
  readonly rawInputRendering: boolean;
  /**
   * AIR reads the plan of an ExitPlanMode from the file that
   * `rawInput.planFilePath` names. A report then carries the path and not the
   * plan text, when the plan file exists.
   */
  readonly planFile: boolean;
  /**
   * The client shows the text of a read or a search that names a path. A
   * report then keeps that text in `content`, where AIR gets only the list
   * of viewed files.
   */
  readonly viewedFileText: boolean;
}

const NO_AIR: AirCapabilities = {
  client: false,
  rawInputRendering: false,
  planFile: false,
  viewedFileText: false,
};
