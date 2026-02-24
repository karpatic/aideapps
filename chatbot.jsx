import React, { useState, useEffect, useRef } from 'react';
import { marked } from "marked";

const DEFAULT_MODEL = 'gpt-5.2';
const LEGACY_DEFAULT_MODELS = new Set(['5.2', 'gpt-4o-mini', 'gpt-4.1-mini']);
const ROUTE_CHAT = 'chat';
const ROUTE_IFRAME = 'iframe';
const ROUTED_RESPONSE_FORMAT = {
    type: 'json_schema',
    json_schema: {
        name: 'aideapps_route_response',
        strict: true,
        schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                destination: {
                    type: 'string',
                    enum: [ROUTE_CHAT, ROUTE_IFRAME],
                },
                chat_response: {
                    type: 'string',
                },
                project: {
                    anyOf: [
                        { type: 'null' },
                        {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                entry: { type: 'string' },
                                files: {
                                    type: 'object',
                                    additionalProperties: { type: 'string' },
                                },
                            },
                            required: ['entry', 'files'],
                        },
                    ],
                },
            },
            required: ['destination', 'chat_response', 'project'],
        },
    },
};

function getStored(key, fallback) {
    try {
        const v = localStorage.getItem(key);
        return v === null ? fallback : v;
    } catch {
        return fallback;
    }
}

function setStored(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // ignore
    }
}

function buildChatCompletionsUrl(baseUrl) {
    const trimmed = (baseUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return 'https://api.openai.com/v1/chat/completions';
    if (trimmed.endsWith('/chat/completions')) return trimmed;
    if (trimmed.endsWith('/v1')) return `${trimmed}/chat/completions`;
    return `${trimmed}/v1/chat/completions`;
}

function normalizeModelId(model) {
    const raw = (model || '').trim();
    if (!raw) return DEFAULT_MODEL;
    const canonical = raw.toLowerCase().replace(/\s+/g, '-');
    if (canonical === 'chatgpt-5.2') return 'gpt-5.2';
    return raw;
}

function isOpenAIHostedBaseUrl(baseUrl) {
    const trimmed = (baseUrl || '').trim();
    if (!trimmed) return true;
    try {
        const url = new URL(trimmed);
        return url.hostname === 'api.openai.com';
    } catch {
        return false;
    }
}

function isLikelyUnsupportedResponseFormatError(message) {
    const m = String(message || '').toLowerCase();
    return (
        m.includes('response_format') ||
        m.includes('json_schema') ||
        m.includes('unsupported') ||
        m.includes('not support')
    );
}

function coerceAssistantContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        const joined = content
            .map((part) => {
                if (typeof part === 'string') return part;
                if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
                return '';
            })
            .join('');
        if (joined.trim()) return joined;
    }
    if (content && typeof content === 'object') {
        try {
            return JSON.stringify(content);
        } catch {
            return '';
        }
    }
    return '';
}

async function callChatCompletions({ apiKey, baseUrl, model, messages, responseFormat }) {
    const url = buildChatCompletionsUrl(baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && apiKey.trim()) {
        headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }

    const payload = {
        model: normalizeModelId(model),
        messages,
        temperature: 0.2,
    };
    if (responseFormat) {
        payload.response_format = responseFormat;
    }

    let resp;
    try {
        resp = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
        });
    } catch (error) {
        throw new Error(error?.message || 'Network request failed.');
    }

    const rawText = await resp.text().catch(() => '');
    let data = {};
    if (rawText) {
        try {
            data = JSON.parse(rawText);
        } catch {
            data = {};
        }
    }

    if (!resp.ok) {
        const msg = data?.error?.message || data?.message || `Request failed (${resp.status})`;
        throw new Error(msg);
    }

    const content = coerceAssistantContent(data?.choices?.[0]?.message?.content);
    if (!content) throw new Error('No assistant content in response.');
    return content;
}

function extractLastJsonCodeBlock(text) {
    if (!text) return null;
    const re = /```json\s*([\s\S]*?)```/gi;
    let match;
    let last = null;
    while ((match = re.exec(text))) {
        last = match[1];
    }
    return last;
}

function parseFirstJsonObject(text) {
    if (!text) return null;
    let start = text.indexOf('{');
    while (start !== -1) {
        let depth = 0;
        let inString = false;
        let escaped = false;

        for (let i = start; i < text.length; i += 1) {
            const ch = text[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }

            if (ch === '"') {
                inString = true;
                continue;
            }
            if (ch === '{') {
                depth += 1;
                continue;
            }
            if (ch === '}') {
                depth -= 1;
                if (depth === 0) {
                    const candidate = text.slice(start, i + 1);
                    try {
                        return JSON.parse(candidate);
                    } catch {
                        break;
                    }
                }
            }
        }
        start = text.indexOf('{', start + 1);
    }
    return null;
}

function normalizeProjectShape(rawProject) {
    if (!rawProject || typeof rawProject !== 'object') return null;
    const files = rawProject.files;
    if (!files || typeof files !== 'object') return null;

    const normalizedFiles = {};
    for (const [k, v] of Object.entries(files)) {
        if (!k) continue;
        const path = k.startsWith('/') ? k : `/${k}`;
        normalizedFiles[path] = String(v ?? '');
    }

    const entryRaw = rawProject.entry || '/app.jsx';
    const entry = entryRaw.startsWith('/') ? entryRaw : `/${entryRaw}`;

    return {
        entry,
        files: normalizedFiles,
    };
}

function tryExtractProject(text) {
    const jsonBlock = extractLastJsonCodeBlock(text);
    if (!jsonBlock) return null;
    try {
        const parsed = JSON.parse(jsonBlock);
        return normalizeProjectShape(parsed);
    } catch {
        return null;
    }
}

function systemPrompt() {
    return [
        'You are a coding chatbot that supports both chat replies and code updates for a buildless React app.',
        'The runtime uses bundless.sucrase.min.js which transpiles JSX and rewrites static imports into dynamic window.import() calls.',
        '',
        'Respond with JSON using this exact shape:',
        '{"destination":"chat|iframe","chat_response":"string","project":null|{"entry":"/app.jsx","files":{"/app.jsx":"..."}}}',
        '',
        'Routing rules:',
        '- Use destination="chat" for normal conversation, Q&A, planning, or explanation-only asks.',
        '- Use destination="iframe" only when the user asks to create, change, or fix app code.',
        '- For destination="chat", set project to null.',
        '- For destination="iframe", include a complete project object and include a short user-facing summary in chat_response.',
        '',
        'Project requirements for destination="iframe":',
        '- The JSON must be {"entry":"/app.jsx","files": {"/app.jsx": "...", "/components/X.jsx": "..."}}.',
        '- Use .jsx (or .js/.ts/.tsx) file extensions in import paths so Bundless can rewrite them.',
        '- The entry file must render into document.getElementById("react-root").',
        '- No external build tools; everything must run in-browser as ES modules.',
        '- Modify the existing files instead of starting over unless asked.',
    ].join('\n');
}

function tryExtractRoutedResponse(text) {
    if (!text) return null;

    const candidates = [];
    const trimmed = text.trim();
    if (trimmed) candidates.push(trimmed);
    const jsonBlock = extractLastJsonCodeBlock(text);
    if (jsonBlock) candidates.push(jsonBlock.trim());

    let parsed = null;
    for (const candidate of candidates) {
        try {
            parsed = JSON.parse(candidate);
            break;
        } catch {
            // continue
        }
    }
    if (!parsed) {
        parsed = parseFirstJsonObject(text);
    }
    if (!parsed || typeof parsed !== 'object') return null;

    const destination = String(parsed.destination || '').toLowerCase();
    if (destination !== ROUTE_CHAT && destination !== ROUTE_IFRAME) return null;

    const chatResponseRaw = parsed.chat_response;
    const chatResponse =
        typeof chatResponseRaw === 'string' && chatResponseRaw.trim()
            ? chatResponseRaw.trim()
            : destination === ROUTE_IFRAME
                ? 'Project updated in preview.'
                : 'Done.';

    if (destination === ROUTE_CHAT) {
        return { destination, chatResponse, project: null };
    }

    const project = normalizeProjectShape(parsed.project);
    if (!project) return null;
    return { destination, chatResponse, project };
}

function stripJsonCodeBlocks(text) {
    if (!text) return '';
    return String(text).replace(/```json[\s\S]*?```/gi, '').trim();
}

function Chatbot({ groupId, userId, viewId = 'default-view', recap, pass, apiKey: apiKeyProp, project, onProjectUpdate }) {
    const [password, setPassword] = useState(pass ? 'pass='+pass : '');
    const [conversation, setConversation] = useState([]);
    const [inputMsg, setInputMsg] = useState('');
    const [showChat, setShowChat] = useState(false);
    const [fullScreen, setFullScreen] = useState(false);
    const [sidePanelVisible, setSidePanelVisible] = useState(false); 
    const [isMobile, setIsMobile] = useState(window.innerWidth < 600);
    const messagesEndRef = useRef(null);
    const [speakingId, setSpeakingId] = useState(null);
    const [selectedVoice, setSelectedVoice] = useState(localStorage.getItem('selectedVoice') || '');
    const [userVoice, setUserVoice] = useState(localStorage.getItem('userVoice') || '');
    const [voiceRate, setVoiceRate] = useState(localStorage.getItem('voiceRate') || 1);
    const [voicePitch, setVoicePitch] = useState(localStorage.getItem('voicePitch') || 0.5);
    const [userPitch, setUserPitch] = useState(localStorage.getItem('userPitch') || 2);
    const [autoSpeak, setAutoSpeak] = useState(localStorage.getItem('autoSpeak') === 'true');
    const [playTillEnd, setPlayTillEnd] = useState(localStorage.getItem('playTillEnd') === 'true');
    const [availableVoices, setAvailableVoices] = useState([]);
    const [isListening, setIsListening] = useState(false);
    const recognitionRef = useRef(null);
    const textAreaRef = useRef(null);
    const [apiKey, setApiKey] = useState(() => apiKeyProp ?? getStored('apiKey', ''));
    const [baseUrl, setBaseUrl] = useState(() => getStored('llmBaseUrl', 'https://api.openai.com/v1'));
    const [model, setModel] = useState(() => {
        const stored = normalizeModelId((getStored('llmModel', '') || '').trim());
        if (!stored || LEGACY_DEFAULT_MODELS.has(stored)) {
            return DEFAULT_MODEL;
        }
        return stored;
    });
    const [isSending, setIsSending] = useState(false);

    useEffect(() => {
        if (apiKeyProp !== undefined) {
            setApiKey(apiKeyProp || '');
        }
    }, [apiKeyProp]);

    useEffect(() => {
        setStored('apiKey', apiKey);
    }, [apiKey]);

    useEffect(() => {
        setStored('llmBaseUrl', baseUrl);
    }, [baseUrl]);

    useEffect(() => {
        setStored('llmModel', model);
    }, [model]);

    useEffect(() => {
        const normalized = normalizeModelId(model);
        if (normalized !== model) {
            setModel(normalized);
        }
    }, [model]);

    useEffect(() => {
        const handleResize = () => setIsMobile(window.innerWidth < 600);
        window.addEventListener('resize', handleResize);
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    useEffect(() => {
        if (showChat) {
            document.body.classList.add('no-scroll');
        } else {
            document.body.classList.remove('no-scroll');
        }
    
        return () => {
            document.body.classList.remove('no-scroll');
        };
    }, [showChat]); 

    useEffect(() => { 
        if (!window.speechSynthesis) return;
        const loadVoices = () => {
            // Force synchronous loading of voices
            speechSynthesis.getVoices();
            
            // Small delay to ensure voices are loaded
            setTimeout(() => {
                const voices = speechSynthesis.getVoices();
                setAvailableVoices(voices);
            }, 100);
        };

        loadVoices();
        speechSynthesis.onvoiceschanged = loadVoices;

        return () => {
            speechSynthesis.onvoiceschanged = null;
        };
    }, []);

    useEffect(() => {
        localStorage.setItem('selectedVoice', selectedVoice);
    }, [selectedVoice]);

    useEffect(() => {
        localStorage.setItem('autoSpeak', autoSpeak);
    }, [autoSpeak]);

    useEffect(() => {
        // Auto-scroll to latest message.
        if (!messagesEndRef.current) return;
        messagesEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, [conversation, showChat]);
 

    const handleMicrophoneClick = async () => {
        if (!recognitionRef.current) {
            const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
            if (!SpeechRecognition) {
                console.error("Speech Recognition API not supported in this browser.");
                return;
            }
    
            recognitionRef.current = new SpeechRecognition();
            recognitionRef.current.continuous = false;
            recognitionRef.current.interimResults = false;
            recognitionRef.current.lang = 'en-US';
    
            recognitionRef.current.onstart = () => {
                setIsListening(true);
            };
    
            recognitionRef.current.onresult = (event) => {
                const transcript = event.results[0][0].transcript;
                setInputMsg(transcript);
            };
    
            recognitionRef.current.onerror = (event) => {
                console.error("Speech recognition error:", event.error);
            };
    
            recognitionRef.current.onend = () => {
                setIsListening(false);
            };
        }
    
        if (isListening) {
            recognitionRef.current.stop();
        } else {
            recognitionRef.current.start();
        }
    };

    const handleMessageSubmit = async (e) => {
        e.preventDefault();
        if (!inputMsg.trim() || isSending) return;

        setInputMsg('');
        const newConv = [...conversation, { role: 'user', content: inputMsg }];
        setConversation(newConv);
        localStorage.setItem('conversation', JSON.stringify(newConv));

        try {
            setIsSending(true);

            const currentProjectText = (() => {
                try {
                    return JSON.stringify(project || null, null, 2);
                } catch {
                    return String(project || '');
                }
            })();

            const messages = [
                { role: 'system', content: systemPrompt() },
                ...newConv.map((m) => ({ role: m.role, content: m.content })),
            ];
            // Add code context to the latest user turn so the assistant can route and update deterministically.
            messages[messages.length - 1] = {
                role: 'user',
                content:
                    `User request:\n${inputMsg}\n\n` +
                    `Current project (for reference):\n${currentProjectText}\n\n` +
                    `Return the required JSON object with destination/chat_response/project.`,
            };

            const useStructuredResponse = isOpenAIHostedBaseUrl(baseUrl);
            let reply;
            try {
                reply = await callChatCompletions({
                    apiKey,
                    baseUrl,
                    model,
                    messages,
                    responseFormat: useStructuredResponse ? ROUTED_RESPONSE_FORMAT : undefined,
                });
            } catch (firstError) {
                // Fallback for OpenAI-compatible servers that reject response_format.
                if (!useStructuredResponse || !isLikelyUnsupportedResponseFormatError(firstError?.message)) {
                    throw firstError;
                }
                reply = await callChatCompletions({
                    apiKey,
                    baseUrl,
                    model,
                    messages,
                });
            }

            let displayReply = reply;
            let extractedProject = null;

            const routed = tryExtractRoutedResponse(reply);
            if (routed) {
                displayReply = routed.chatResponse;
                extractedProject = routed.project;
            } else {
                extractedProject = tryExtractProject(reply);
                if (extractedProject) {
                    const plainTextSummary = stripJsonCodeBlocks(reply);
                    displayReply = plainTextSummary || 'Project updated in preview.';
                }
            }

            const updatedConv = [...newConv, { role: 'assistant', content: displayReply }];
            setConversation(updatedConv);
            localStorage.setItem('conversation', JSON.stringify(updatedConv));

            if (extractedProject && typeof onProjectUpdate === 'function') {
                onProjectUpdate(extractedProject);
                try {
                    localStorage.setItem('generatedProject', JSON.stringify(extractedProject));
                } catch {
                    // ignore
                }
            }

            if (autoSpeak) {
                speak(displayReply, updatedConv.length - 1, 'assistant');
            }
        } catch (error) {
            console.error("Error sending message:", error);
            const updatedConv = [...newConv, { role: 'assistant', content: `Error: ${error?.message || String(error)}` }];
            setConversation(updatedConv);
            localStorage.setItem('conversation', JSON.stringify(updatedConv));
        } finally {
            setIsSending(false);
        }
    };

    const toggleSidePanel = () => {
        setSidePanelVisible(!sidePanelVisible); 
    };

    const insertPreMadeMessage = (msg) => {
        setInputMsg(msg);
    };

    const resetChat = async () => {
        try { 
            setConversation([]); // Clear the local conversation
            localStorage.removeItem('conversation'); // Clear the conversation from localStorage
        } catch (error) {
            console.error("Error resetting chat:", error);
        }
    };

    const loadChat = async () => { 
        try {
            const storedConversation = localStorage.getItem('conversation');
            if (storedConversation) {
                setConversation(JSON.parse(storedConversation));
            } else {
                setConversation([]);
            }
        } catch (error) {
            console.error("Error loading chat:", error);
        }
    };
            

    useEffect(() => {  
        setConversation([]); // Clear the conversation when viewId changes
    }, [groupId, userId, viewId]);

    useEffect(() => {
        loadChat();
    }, [viewId]);

    const preMadeMessages = [
        { label: "Vibe Check", message: "Hello! Can I get a vibe check on the chat?" },
        { label: "Notifications", message: "Hello! Anything to know about the chat?" },
        { label: "Reflect", message: "Hello! Reflect on the day, please!" }
    ];

    const speak = (text, messageId, forcedRole) => {
        if (speakingId === messageId) {
            speechSynthesis.cancel();
            setSpeakingId(null);
            return;
        }
    
        speechSynthesis.cancel();
    
        const utteranceQueue = [];
        const chunkSize = 140; // Adjust chunk size as needed
        for (let i = 0; i < text.length; i += chunkSize) {
            const chunk = text.slice(i, i + chunkSize);
            const utterance = new SpeechSynthesisUtterance(chunk);
            utteranceQueue.push(utterance);
        }
    
        const voices = speechSynthesis.getVoices();
        const isUserMessage = forcedRole ? 
            forcedRole === 'user' : 
            conversation[messageId]?.role === 'user';
    
        utteranceQueue.forEach((utterance, index) => {
            if (isUserMessage && userVoice) {
                const userVoiceObj = voices.find(voice => voice.name === userVoice);
                if (userVoiceObj) {
                    utterance.voice = userVoiceObj;
                    utterance.lang = userVoiceObj.lang;
                }
            } else if (selectedVoice) {
                const selectedVoiceObj = voices.find(voice => voice.name === selectedVoice);
                if (selectedVoiceObj) {
                    utterance.voice = selectedVoiceObj;
                    utterance.lang = selectedVoiceObj.lang;
                }
            }
    
            utterance.rate = parseFloat(voiceRate);
            utterance.pitch = isUserMessage ? parseFloat(userPitch) : parseFloat(voicePitch);
    
            utterance.onend = () => {
                if (index === utteranceQueue.length - 1) {
                    setSpeakingId(null);
                    if (playTillEnd) {
                        const nextMsg = conversation[messageId + 1];
                        if (nextMsg) {
                            speak(nextMsg.content, messageId + 1);
                        }
                    }
                }
            };
        });
    
        setSpeakingId(messageId);
    
        setTimeout(() => {
            utteranceQueue.forEach(utterance => speechSynthesis.speak(utterance));
        }, 50);
    };

    // Add auto-growing textarea functionality
    useEffect(() => {
        if (textAreaRef.current) {
            // Reset height to auto to get accurate scrollHeight
            textAreaRef.current.style.height = 'auto';
            // Set to scrollHeight to match content
            textAreaRef.current.style.height = `${textAreaRef.current.scrollHeight}px`;
        }
    }, [inputMsg]);

    const handleKeyDown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleMessageSubmit(e);
        }
    };
 

    return (
        <>
            {!showChat && (
                <button className="chat-float-button" onClick={() => setShowChat(true)}>
                    Chat
                </button>
            )}
            {showChat && (
                <div className={`chat-window ${(fullScreen || isMobile) ? 'fullscreen' : ''}`}>
                    <div className="chat-header">
                        <div className="header-buttons">
                            {!isMobile && (
                                <button className="header-button" onClick={() => setFullScreen(!fullScreen)}>
                                    {fullScreen ? "Exit ⤢" : "⤡"}
                                </button>
                            )}
                            <button className="header-button" onClick={toggleSidePanel}>
                                ...
                            </button>
                        </div>
                        <h3>Chat {viewId.replace('recap-','').replace(/20(..)/g,'$1')}</h3>
                        <button 
                            className="header-button" 
                            onClick={() => {
                                if (sidePanelVisible) {
                                    setSidePanelVisible(false);
                                } else {
                                    setShowChat(false);
                                }
                            }}
                        >✕</button>
                    </div>

                    {sidePanelVisible && (
                        <div className="side-panel">
                            <h3>Settings</h3>
                            <button className="reset-button" onClick={resetChat}>Reset Chat</button>
                            <div style={{ marginBottom: 12 }}>
                                <h4>LLM</h4>
                                <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>API Key</label>
                                <input
                                    type="password"
                                    value={apiKey}
                                    onChange={(e) => setApiKey(e.target.value)}
                                    placeholder="(optional for local servers)"
                                    style={{ width: '100%', padding: 8, boxSizing: 'border-box' }}
                                />
                                <label style={{ display: 'block', fontSize: 12, marginTop: 10, marginBottom: 4 }}>Base URL</label>
                                <input
                                    type="text"
                                    value={baseUrl}
                                    onChange={(e) => setBaseUrl(e.target.value)}
                                    placeholder="https://api.openai.com/v1"
                                    style={{ width: '100%', padding: 8, boxSizing: 'border-box' }}
                                />
                                <label style={{ display: 'block', fontSize: 12, marginTop: 10, marginBottom: 4 }}>Model</label>
                                <input
                                    type="text"
                                    value={model}
                                    onChange={(e) => setModel(e.target.value)}
                                    placeholder={DEFAULT_MODEL}
                                    style={{ width: '100%', padding: 8, boxSizing: 'border-box' }}
                                />
                            </div>
                            <div className="checkbox-group">
                                <label className="checkbox-label">
                                    <input
                                        type="checkbox"
                                        checked={autoSpeak}
                                        onChange={(e) => setAutoSpeak(e.target.checked)}
                                    />
                                    <span>Auto Play 🔊 Responses</span>
                                </label>
                                <label className="checkbox-label">
                                    <input
                                        type="checkbox"
                                        checked={playTillEnd}
                                        onChange={(e) => {
                                            setPlayTillEnd(e.target.checked);
                                            localStorage.setItem('playTillEnd', e.target.checked);
                                        }}
                                    />
                                    <span>Play 🔊 Till End</span>
                                </label>
                            </div>
                            <div>
                                <h4>Assistant Voice Settings</h4>
                                <select 
                                    value={selectedVoice}
                                    onChange={(e) => {
                                        const newVoice = e.target.value;
                                        setSelectedVoice(newVoice);
                                        localStorage.setItem('selectedVoice', newVoice);
                                    }}
                                    className="voice-select"
                                >
                                    <option value="">Default Voice</option>
                                    {availableVoices.map((voice, index) => (
                                        <option key={index} value={voice.name}>
                                            {`${voice.name} (${voice.lang})`}
                                        </option>
                                    ))}
                                </select>

                                <div className="voice-setting">
                                    <span>Pitch:</span>
                                    <input 
                                        type="range" 
                                        min="0.5" 
                                        max="2" 
                                        step="0.1" 
                                        value={voicePitch}
                                        onChange={(e) => {
                                            setVoicePitch(e.target.value);
                                            localStorage.setItem('voicePitch', e.target.value);
                                        }}
                                    />
                                    <span>{voicePitch}x</span>
                                </div>

                                <h4>User Voice Settings</h4>
                                <select 
                                    value={userVoice}
                                    onChange={(e) => {
                                        const newVoice = e.target.value;
                                        setUserVoice(newVoice);
                                        localStorage.setItem('userVoice', newVoice);
                                    }}
                                    className="voice-select"
                                >
                                    <option value="">Default Voice</option>
                                    {availableVoices.map((voice, index) => (
                                        <option key={index} value={voice.name}>
                                            {`${voice.name} (${voice.lang})`}
                                        </option>
                                    ))}
                                </select>

                                <div className="voice-setting">
                                    <span>Pitch:</span>
                                    <input 
                                        type="range" 
                                        min="0.5" 
                                        max="2" 
                                        step="0.1" 
                                        value={userPitch}
                                        onChange={(e) => {
                                            setUserPitch(e.target.value);
                                            localStorage.setItem('userPitch', e.target.value);
                                        }}
                                    />
                                    <span>{userPitch}x</span>
                                </div>

                                <div className="voice-setting">
                                    <span>Rate:</span>
                                    <input 
                                        type="range" 
                                        min="0.5" 
                                        max="2" 
                                        step="0.1" 
                                        value={voiceRate}
                                        onChange={(e) => {
                                            setVoiceRate(e.target.value);
                                            localStorage.setItem('voiceRate', e.target.value);
                                        }}
                                    />
                                    <span>{voiceRate}x</span>
                                </div>
                            </div>
                        </div>
                    )}

                    <div className="chat-box">
                        <div ref={messagesEndRef} className="messages-container">
                            {conversation.map((msg, i) => (
                                <div key={i} className={`message-wrapper ${msg.role}`}> 
                                    <div className="message-bubble" 
                                         dangerouslySetInnerHTML={{ __html: marked(msg.content) }}>
                                    </div>
                                    {window?.speechSynthesis && msg.role === 'assistant' && (
                                        <button 
                                            onClick={() => speak(msg.content, i)}
                                            className={`speak-button ${speakingId === i ? 'speaking' : ''}`}
                                            title={speakingId === i ? "Stop speech" : "Play text as speech"}
                                        >
                                            {speakingId === i ? '🔈' : '🔊'}
                                        </button>
                                    )} 
                                </div>
                            ))}
                            {conversation.length === 0 && (
                                <div className="premade-messages">
                                    {preMadeMessages.map((item, idx) => (
                                        <button
                                            key={idx}
                                            onClick={() => insertPreMadeMessage(item.message)}
                                            className="premade-button"
                                        >
                                            {item.label}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>

                    <form onSubmit={handleMessageSubmit} className="chat-form">
                        {(window.SpeechRecognition || window.webkitSpeechRecognition) && (
                            <button
                                type="button"
                                onClick={handleMicrophoneClick}
                                className={`mic-button ${isListening ? 'listening' : ''}`}
                            >
                                {isListening ? '⬤' : '🎤'}
                            </button>
                        )}
                        { /* createa a row flexbox for input and button */}
                        <div style={{ display: 'flex', width: '100%' }}> 
                            <textarea 
                                ref={textAreaRef}
                                value={inputMsg}
                                onChange={(e) => setInputMsg(e.target.value)}
                                onKeyDown={handleKeyDown}
                                placeholder="Type your message..."
                                className="chat-input auto-growing-textarea"
                                rows="1"
                            />
                            <button type="submit" className="send-button" disabled={isSending}>
                                <pre>{isSending ? 'Sending…' : 'Send ➤'}</pre>
                            </button>
                        </div>
                    </form>
                </div>
            )}
        </>
    );
}

export default Chatbot;
