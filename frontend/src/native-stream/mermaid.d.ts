declare module "@mermaid" {
  interface MermaidApi {
    initialize(config: { startOnLoad?: boolean; securityLevel?: string; theme?: string; fontFamily?: string; themeVariables?: { background: string }; suppressErrorRendering?: boolean }): void;
    render(id: string, text: string): Promise<{ svg: string }>;
  }
  const mermaid: MermaidApi;
  export default mermaid;
}
