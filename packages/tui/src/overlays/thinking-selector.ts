import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, type ConfiguredThinkingLevel, getConfiguredThinkingLevelMetadata } from "../thinking";
import { type SelectItem, SelectList, type SgrMouseEvent } from "../index";
import { getSelectListTheme } from "../theme/theme";
import { OverlayPanel } from "../chrome/overlay-box";
import { routeSelectListMouseWithTopBorder } from "../chrome/select-list-mouse-routing";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { SelectListSheet } from "../native/picker";

/**
 * Component that renders a thinking level selector with borders
 */
export class ThinkingSelectorComponent extends OverlayPanel {
	#selectList: SelectList;
	#sheet: SelectListSheet;

	constructor(
		currentLevel: ConfiguredThinkingLevel | undefined,
		availableLevels: ConfiguredThinkingLevel[],
		onSelect: (level: ConfiguredThinkingLevel) => void,
		onCancel: () => void,
	) {
		super("Thinking Level", "omp.overlay.thinking");

		const thinkingLevels: SelectItem[] = availableLevels.map(getConfiguredThinkingLevelMetadata);

		// Create selector
		this.#selectList = new SelectList(thinkingLevels, thinkingLevels.length, getSelectListTheme());

		// Preselect current level
		const currentIndex = thinkingLevels.findIndex(item => item.value === currentLevel);
		if (currentIndex !== -1) {
			this.#selectList.setSelectedIndex(currentIndex);
		}

		this.#selectList.onSelect = item => {
			onSelect(item.value as ConfiguredThinkingLevel);
		};

		this.#selectList.onCancel = () => {
			onCancel();
		};

		this.addChild(this.#selectList);
		this.#sheet = new SelectListSheet(this.#selectList, {
			title: "Thinking level",
			icon: "brain",
			noun: "levels",
			current: currentLevel ? [currentLevel] : [],
			// Ordinary depths fill the meter up to Max; non-depth modes have none.
			columns: [{ id: "depth", format: "bar" }],
			decorate: item => {
				const level = item.value as ConfiguredThinkingLevel;
				if (level === AUTO_THINKING || level === Effort.Persistent) return undefined;
				const depth =
					level === "off" || level === "inherit" ? 0 : (STANDARD_EFFORTS.indexOf(level) + 1) / STANDARD_EFFORTS.length;
				return { facts: { depth } };
			},
		});
	}

	override describe(cx: DescribeContext): NativeNode | null {
		return cx.supports("picker") ? this.#sheet.describe() : super.describe(cx);
	}

	/** Picker pointer events drive the list exactly as its keys do. */
	handleNativeEvent(event: NativeUiEvent): void {
		this.#sheet.handle(event);
	}

	getSelectList(): SelectList {
		return this.#selectList;
	}

	routeMouse(event: SgrMouseEvent, line: number, col: number): void {
		routeSelectListMouseWithTopBorder(this.#selectList, event, line, col);
	}
}
