import { useState, useRef, useCallback, useEffect } from "react";
import { transcribeAudio } from "../api/interview";

interface VoiceInputOptions {
  onResult?: (text: string) => void;
  onError?: (message: string) => void;
  paused?: boolean;
}

export default function useVoiceInput({ onResult, onError, paused = false }: VoiceInputOptions = {}) {
  const [isRequesting, setIsRequesting] = useState(false);
  const mounted = useRef(false);
  const request = useRef(0);
  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const onResultRef = useRef(onResult);

  useEffect(() => {
    onResultRef.current = onResult;
  }, [onResult]);

  // Check if getUserMedia is available
  const isSupported =
    typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

  const stopListening = useCallback(async () => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === "inactive") return;

    // Stop recording — triggers ondataavailable + onstop
    return new Promise<void>((resolve) => {
      recorder.onstop = async () => {
        setIsListening(false);
        // Build audio blob from chunks
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType });
        chunksRef.current = [];

        // Release microphone
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        mediaRecorderRef.current = null;

        // Skip if too short (< 0.5s of data, likely accidental)
        if (blob.size < 1000) {
          resolve();
          return;
        }

        // Send to backend for transcription
        setIsTranscribing(true);
        try {
          const { text } = (await transcribeAudio(blob)) as { text?: string };
          if (text && onResultRef.current) {
            onResultRef.current(text);
          }
        } catch (err) {
          console.error("Transcription failed:", err);
          onError?.("语音转写失败，请检查网络后重新录音");
        } finally {
          setIsTranscribing(false);
        }
        resolve();
      };

      recorder.stop();
    });
  }, [onError]);

  useEffect(() => {
    if (!paused) return;
    request.current++;
    if (isListening) void stopListening();
  }, [paused, isListening, stopListening]);

  const startListening = useCallback(async () => {
    if (!isSupported || paused) return;
    const id = ++request.current;
    setIsRequesting(true);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mounted.current || id !== request.current) { stream.getTracks().forEach(track => track.stop()); return; }
      streamRef.current = stream;

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";

      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      mediaRecorderRef.current = recorder;
      recorder.start(250); // Collect data every 250ms
      setIsListening(true);
    } catch (err) {
      streamRef.current?.getTracks().forEach(track => track.stop());
      streamRef.current = null;
      console.error("Microphone access failed:", err);
      onError?.("无法使用麦克风，请检查设备和录音权限");
      setIsListening(false);
    } finally {
      setIsRequesting(false);
    }
  }, [isSupported, onError, paused]);

  const toggle = useCallback(() => {
    if (isListening) {
      stopListening();
    } else if (!isTranscribing) {
      startListening();
    }
  }, [isListening, isTranscribing, startListening, stopListening]);

  // Cleanup on unmount
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      if (mediaRecorderRef.current?.state !== "inactive") {
        try {
          mediaRecorderRef.current?.stop();
        } catch {
          /* cleanup, safe to ignore */
        }
      }
    };
  }, []);

  return { isListening, isTranscribing, isRequesting, isSupported, toggle };
}
