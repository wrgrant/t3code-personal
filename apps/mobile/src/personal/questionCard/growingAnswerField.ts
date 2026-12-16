import { useCallback, useState } from "react";
import type { TextInputContentSizeChangeEvent } from "react-native";

/** The custom-answer field grows with its text up to this height, then scrolls inside. */
export const ANSWER_FIELD_MIN_HEIGHT = 54;
export const ANSWER_FIELD_MAX_HEIGHT = 160;

export const answerFieldHeight = (contentHeight: number) =>
  Math.min(ANSWER_FIELD_MAX_HEIGHT, Math.max(ANSWER_FIELD_MIN_HEIGHT, Math.ceil(contentHeight)));

/** The paste wrapper doesn't size a multiline input to its text, so the field sets its own height. */
export function useGrowingAnswerField() {
  const [height, setHeight] = useState(ANSWER_FIELD_MIN_HEIGHT);
  const onContentSizeChange = useCallback(
    (event: TextInputContentSizeChangeEvent) =>
      setHeight(answerFieldHeight(event.nativeEvent.contentSize.height)),
    [],
  );
  return { style: { height }, onContentSizeChange };
}
