/**
 * AI Chatbot Widget - Smart Role-Aware Assistant
 * Intelligent AI-powered assistant that adapts to user role (student, teacher, admin, guest)
 * Part of ITERasn hub Enhancement Suite
 */

// Server caps (server/routes/ai.routes.js): message <=2000 chars, context/systemPrompt <=1000 chars.
const CHAT_REQUEST_TIMEOUT_MS = 30000;
const CHAT_MAX_MESSAGE_LENGTH = 2000;
const CHAT_HISTORY_LIMIT = 20;
const CHAT_CONTEXT_LIMIT = 1000;
// Staged waiting copy after CHAT_STAGED_WAITING_MS (no fake progress %).
const CHAT_STAGED_WAITING_MS = 8000;
const CHAT_STAGED_WAITING_TEXT = 'Still thinking — this can take a moment. Press Stop to cancel.';
// Char counter appears once the draft passes this length (of CHAT_MAX_MESSAGE_LENGTH).
const CHAT_COUNTER_THRESHOLD = 1600;
const CHAT_INPUT_MAX_HEIGHT_PX = 120;
// Provenance label shown on every bot bubble (addMessage third arg).
// 'notice' covers local system notices (over-long draft, still-answering,
// stopped) that are neither an answer nor an AI outage.
const CHAT_SOURCE_LABELS = {
    ai: 'AI answer',
    portal: 'Built-in portal answer',
    offline: 'Offline helper',
    unavailable: 'Unavailable notice',
    notice: 'Notice'
};

class Chatbot {
    constructor() {
        // chatbot.css keeps the panel closed/hidden unless <html> has the `js` class.
        document.documentElement.classList.add('js');
        this.isOpen = false;
        this.isLoading = false;
        this.messages = [];
        this.abortController = null;
        this._stopRequested = false;
        this._requestSeq = 0;
        this._loadingNoticeShown = false;
        this.typingIndicator = null;
        this.sendBtn = null;
        this.stopBtn = null;
        this.container = null;
        this.toggleBtn = null;
        this.messagesContainer = null;
        this.input = null;
        this.statusDot = null;
        this.statusTextEl = null;
        this.clearBtn = null;
        this.charCounter = null;
        this.lastUserMessage = null;
        this._lastResponseSource = null;
        this._aiUnavailable = false;
        this._chatGeneration = 0;
        this._stagedWaitingMs = CHAT_STAGED_WAITING_MS;
        this._chatViewportTracking = false;
        this._chatViewportWindowTracking = false;
        this._chatViewportUpdatePending = false;
        this._chatViewportChangeHandler = null;
        this.userRole = this.detectUserRole();
        this.pageContext = this.detectPageContext();
        
        // Initialize role-specific configurations
        this.initRoleConfig();
        this.init();
    }

    /**
     * Check if the user is truly authenticated (has valid access token and user data)
     * @returns {boolean} True if user is authenticated
     */
    isAuthenticated() {
        try {
            const accessToken = localStorage.getItem('accessToken');
            const userData = localStorage.getItem('user');
            
            if (!accessToken || !userData) {
                return false;
            }
            
            const user = JSON.parse(userData);
            return user && user.role;
        } catch (e) {
            return false;
        }
    }

    /**
     * Detect user role from localStorage, URL, or page context
     * SECURITY: Only return authenticated roles if user is actually logged in
     */
    detectUserRole() {
        // SECURITY CHECK: First verify user is authenticated
        if (!this.isAuthenticated()) {
            // Not authenticated - always return guest regardless of URL
            return 'guest';
        }
        
        // Check localStorage for user data (already verified in isAuthenticated)
        const userData = localStorage.getItem('user');
        if (userData) {
            try {
                const user = JSON.parse(userData);
                if (user.role) return user.role.toLowerCase();
            } catch (e) {}
        }

        // Check for demo role in localStorage (only if authenticated)
        const demoRole = localStorage.getItem('demoRole');
        if (demoRole) return demoRole.toLowerCase();

        // SECURITY: If authenticated but no role found, treat as guest
        // This prevents any unauthorized access when user data is corrupted
        return 'guest';
    }

    /**
     * Detect current page context
     */
    detectPageContext() {
        let rawPath = window.location.pathname || '/';
        if (rawPath.startsWith('/r/')) {
            try {
                if (window.LinkEncoding && typeof window.LinkEncoding.getEncodedRedirectUrl === 'function') {
                    rawPath = window.LinkEncoding.getEncodedRedirectUrl(rawPath) || rawPath;
                } else {
                    const token = rawPath.slice(3).replace(/-/g, '+').replace(/_/g, '/');
                    rawPath = decodeURIComponent(escape(atob(token)));
                }
            } catch (_) {
                // Keep raw pathname if decoding fails
            }
        }
        const path = rawPath.toLowerCase();
        
        if (path === '/' || path.includes('index.html')) return 'home';
        if (path.includes('creator')) return 'creator';
        if (path.includes('login')) return 'login';
        if (path.includes('register')) return 'register';
        if (path.includes('attendance')) return 'attendance';
        if (path.includes('marks')) return 'marks';
        if (path.includes('timetable')) return 'timetable';
        if (path.includes('notes')) return 'notes';
        if (path.includes('assignment')) return 'assignments';
        if (path.includes('events')) return 'events';
        if (path.includes('clubs')) return 'clubs';
        if (path.includes('hostel') || path.includes('mess')) return 'hostel';
        if (path.includes('forum')) return 'forum';
        if (path.includes('admit-card')) return 'admitcard';
        if (path.includes('analytics')) return 'analytics';
        if (path.includes('users')) return 'users';
        if (path.includes('approvals')) return 'approvals';
        if (path.includes('announcements')) return 'announcements';
        if (path.includes('departments')) return 'departments';
        if (path.includes('settings')) return 'settings';
        if (path.includes('question-bank')) return 'questionbank';
        if (path.includes('rubric')) return 'rubric';
        if (path.includes('students')) return 'mystudents';
        
        return 'dashboard';
    }

    /**
     * Initialize role-specific configurations
     */
    initRoleConfig() {
        // Role-specific FAQ databases
        this.faqDatabases = {
            student: this.getStudentFAQ(),
            teacher: this.getTeacherFAQ(),
            admin: this.getAdminFAQ(),
            guest: this.getGuestFAQ()
        };

        // Role-specific quick actions
        this.quickActionsConfig = {
            student: [
                { text: ' Attendance', query: 'Check my attendance' },
                { text: ' Marks', query: 'View my marks' },
                { text: ' Study Notes', query: 'Study materials and PYQs' },
                { text: ' Solve Question', query: 'Help me solve a question' },
                // Link (not a query): only in the student config, and
                // detectUserRole() only returns 'student' when authenticated.
                { text: 'Study tools', href: '/dashboard/student-ai-assistant.html' }
            ],
            teacher: [
                { text: ' Mark Attendance', query: 'How to mark attendance?' },
                { text: ' Upload Marks', query: 'How to upload student marks?' },
                { text: ' Assignments', query: 'Create and manage assignments' },
                { text: ' My Students', query: 'View my students' }
            ],
            admin: [
                { text: ' Users', query: 'Manage users' },
                { text: ' Approvals', query: 'Pending approvals' },
                { text: ' Analytics', query: 'System analytics' },
                { text: ' Announcements', query: 'Create announcements' }
            ],
            guest: [
                { text: ' About ITER', query: 'Tell me about ITER' },
                { text: ' Features', query: 'What features does ITERasn hub have?' },
                { text: ' How to Register', query: 'How to register?' },
                { text: ' Login Help', query: 'How to login?' }
            ]
        };

        // Set current quick actions based on role
        this.quickActions = this.quickActionsConfig[this.userRole] || this.quickActionsConfig.guest;
    }

    /**
     * Student-specific FAQ database
     */
    getStudentFAQ() {
        return {
            // Attendance
            'attendance': {
                keywords: ['attendance', 'present', 'absent', 'percentage', 'classes', 'check attendance'],
                answer: ` <strong>Attendance Tracking</strong>\n\nView your attendance in the <a href="/dashboard/student-attendance.html" class="nav-suggestion"> Attendance Section</a>.\n\n<strong>Features:</strong>\n• Subject-wise attendance breakdown\n• Heatmap calendar visualization\n• Low attendance alerts (below 75%)\n• Attendance prediction\n\n<strong>Tip:</strong> Minimum 75% attendance is required for exam eligibility!`
            },
            'low attendance': {
                keywords: ['low attendance', 'shortage', 'attendance issue', 'below 75', 'attendance problem'],
                answer: ` <strong>Low Attendance Alert</strong>\n\nIf your attendance is below 75%:\n1. Submit an attendance regularization form\n2. Contact your department HOD\n3. Provide medical certificates if applicable\n4. Attend extra classes if available\n\nCheck your status: <a href="/dashboard/student-attendance.html" class="nav-suggestion"> Attendance Section</a>`
            },
            // Marks & Performance
            'marks': {
                keywords: ['marks', 'grades', 'result', 'cgpa', 'sgpa', 'performance', 'view marks', 'my marks'],
                answer: ` <strong>Academic Performance</strong>\n\nView your marks in <a href="/dashboard/student-marks.html" class="nav-suggestion"> Marks Section</a>.\n\n<strong>Available:</strong>\n• Subject-wise marks breakdown\n• SGPA/CGPA calculation\n• Performance trends & analytics\n• Grade distribution charts\n• Semester comparison\n\n<strong>Tip:</strong> Track your progress regularly to identify areas for improvement!`
            },
            // Study & Learning
            'solve': {
                keywords: ['solve', 'question', 'problem', 'help me', 'answer', 'solution', 'doubt', 'stuck'],
                answer: ` <strong>I'd love to help you solve problems!</strong>\n\nHere's how I can assist:\n\n1. <strong>Share your question</strong> - Type it out or describe the topic\n2. <strong>Tell me the subject</strong> - Math, Physics, Programming, etc.\n3. <strong>Show your attempt</strong> - I can guide you from where you're stuck\n\n<strong>Resources:</strong>\n• <a href="/dashboard/student-notes.html" class="nav-suggestion"> Study Notes</a> - Reference materials\n• <a href="/dashboard/student-forum.html" class="nav-suggestion"> Forum</a> - Ask peers & faculty\n• <a href="/dashboard/student-notes.html?type=pyqs" class="nav-suggestion"> PYQs</a> - Practice problems\n\nGo ahead, share your question! `
            },
            'notes': {
                keywords: ['notes', 'study material', 'pdf', 'lecture notes', 'materials', 'study'],
                answer: ` <strong>Study Materials</strong>\n\nAccess resources in <a href="/dashboard/student-notes.html" class="nav-suggestion"> Study Notes</a>.\n\n<strong>Available:</strong>\n• Subject-wise lecture notes\n• PDF presentations\n• Video lecture links\n• Reference materials\n• <a href="/dashboard/student-notes.html?type=pyqs" class="nav-suggestion"> Previous Year Questions (PYQs)</a>\n\n<strong>Tip:</strong> Download notes for offline study!`
            },
            'pyq': {
                keywords: ['pyq', 'previous year', 'question papers', 'old papers', 'question bank', 'past papers'],
                answer: ` <strong>Previous Year Questions</strong>\n\nAccess PYQs in <a href="/dashboard/student-notes.html?type=pyqs" class="nav-suggestion"> PYQ Section</a>.\n\n<strong>Features:</strong>\n• Filter by subject, year & exam type\n• Download question papers\n• View solutions (where available)\n• Practice mode\n\n<strong>Pro Tip:</strong> Solve PYQs to understand exam patterns!`
            },
            // Timetable
            'timetable': {
                keywords: ['timetable', 'schedule', 'classes', 'timings', 'lecture', 'class schedule'],
                answer: ` <strong>Class Schedule</strong>\n\nView your timetable in <a href="/dashboard/student-timetable.html" class="nav-suggestion"> Timetable</a>.\n\n<strong>Features:</strong>\n• Daily/weekly class schedule\n• Current class highlight\n• Subject & faculty details\n• Room numbers\n• Break timings\n\n<strong>Tip:</strong> Check for any schedule changes in announcements!`
            },
            // Exams
            'exam': {
                keywords: ['exam', 'examination', 'test', 'mid term', 'end term', 'semester'],
                answer: ` <strong>Examination Information</strong>\n\n<strong>Before Exam:</strong>\n• Download admit card: <a href="/dashboard/student-admit-card.html" class="nav-suggestion"> Admit Card</a>\n• Check exam schedule on notice board\n• Review <a href="/dashboard/student-notes.html?type=pyqs" class="nav-suggestion"> PYQs</a>\n\n<strong>On Exam Day:</strong>\n• Carry college ID & admit card\n• Report 30 mins before exam\n• Bring necessary stationery\n\nGood luck! `
            },
            'admit card': {
                keywords: ['admit card', 'hall ticket', 'exam card', 'download admit'],
                answer: ` <strong>Admit Card</strong>\n\nDownload from <a href="/dashboard/student-admit-card.html" class="nav-suggestion"> Admit Card Section</a>.\n\n<strong>Includes:</strong>\n• Your photo & details\n• Exam schedule\n• Examination center\n• Important instructions\n• QR code verification\n\n<strong>Important:</strong> Print and keep it safe!`
            },
            // Events & Activities
            'events': {
                keywords: ['events', 'fest', 'competition', 'activities', 'techfest', 'cultural'],
                answer: ` <strong>Events & Activities</strong>\n\nExplore events in <a href="/dashboard/student-events.html" class="nav-suggestion"> Events Section</a>.\n\n<strong>Upcoming:</strong>\n• Technical fests\n• Cultural events\n• Workshops & seminars\n• Competitions\n• Sports events\n\n<strong>Tip:</strong> Register early - seats fill up fast!`
            },
            'clubs': {
                keywords: ['clubs', 'society', 'join', 'member', 'technical club', 'cultural club'],
                answer: ` <strong>Student Clubs</strong>\n\nExplore clubs in <a href="/dashboard/student-clubs.html" class="nav-suggestion"> Clubs Section</a>.\n\n<strong>Categories:</strong>\n• Technical clubs (Coding, Robotics, AI/ML)\n• Cultural societies (Music, Dance, Drama)\n• Sports teams\n• Professional chapters (IEEE, ACM)\n\n<strong>Tip:</strong> Join clubs to build skills & network!`
            },
            // Hostel
            'hostel': {
                keywords: ['hostel', 'room', 'accommodation', 'hostel fee', 'room complaint'],
                answer: ` <strong>Hostel Services</strong>\n\nAccess hostel info in <a href="/dashboard/student-hostel-menu.html" class="nav-suggestion"> Hostel Section</a>.\n\n<strong>Features:</strong>\n• Weekly mess menu\n• Room complaint form\n• Hostel rules & guidelines\n• Leave application\n• Room allocation details`
            },
            'mess': {
                keywords: ['mess', 'menu', 'food', 'canteen', 'lunch', 'dinner', 'breakfast'],
                answer: ` <strong>Mess Menu</strong>\n\nCheck weekly menu at <a href="/dashboard/student-hostel-menu.html" class="nav-suggestion"> Mess Menu</a>.\n\n<strong>Includes:</strong>\n• Breakfast, Lunch, Snacks, Dinner\n• Special weekend menu\n• Nutritional information\n\n<strong>Feedback:</strong> Share your suggestions to improve mess quality!`
            },
            // Forum
            'forum': {
                keywords: ['forum', 'discussion', 'ask question', 'doubt', 'query', 'help from students'],
                answer: ` <strong>Student Forum</strong>\n\nJoin discussions in <a href="/dashboard/student-forum.html" class="nav-suggestion"> Forum</a>.\n\n<strong>Features:</strong>\n• Ask academic questions\n• Get answers from peers & faculty\n• Join study discussions\n• Share resources\n• Upvote helpful answers\n\n<strong>Tip:</strong> Search before asking - your question might be answered!`
            },
            // Fee
            'fee': {
                keywords: ['fee', 'fees', 'payment', 'tuition', 'scholarship', 'fee payment', 'pay fee'],
                answer: `<strong>Fee Information</strong>\n\n<strong>Fee Payment &amp; Receipts:</strong>\n• Record payments in <a href="/dashboard/student-payment-make.html" class="nav-suggestion">Make a Payment</a>\n• Track receipts &amp; status in <a href="/dashboard/student-payment-history.html" class="nav-suggestion">Payment History</a>\n\n<strong>Scholarships:</strong>\n• Apply through the Accounts / Admin Office\n• Check eligibility criteria (merit-based &amp; need-based)\n\n<strong>Need help?</strong> Contact the Accounts section for billing queries.`
            },
            // Dashboard
            'dashboard': {
                keywords: ['dashboard', 'home', 'main page', 'overview', 'my dashboard'],
                answer: ` <strong>Student Dashboard</strong>\n\nGo to <a href="/dashboard/student.html" class="nav-suggestion"> Dashboard</a>.\n\n<strong>Quick Overview:</strong>\n• Attendance summary\n• Upcoming deadlines\n• Recent announcements\n• Quick links to all features\n• Performance metrics`
            }
        };
    }

    /**
     * Teacher-specific FAQ database
     */
    getTeacherFAQ() {
        return {
            'attendance': {
                keywords: ['attendance', 'mark attendance', 'take attendance', 'class attendance'],
                answer: ` <strong>Mark Attendance</strong>\n\nTake attendance in <a href="/dashboard/teacher-attendance.html" class="nav-suggestion"> Attendance Section</a>.\n\n<strong>Features:</strong>\n• Mark student attendance (Present/Absent/Late)\n• Bulk attendance marking\n• View attendance reports\n• Export attendance data\n• Send low attendance alerts\n\n<strong>Tip:</strong> Take attendance at the start of each class!`
            },
            'marks': {
                keywords: ['marks', 'upload marks', 'enter marks', 'grades', 'grading', 'student marks'],
                answer: ` <strong>Upload Marks</strong>\n\nEnter marks in <a href="/dashboard/teacher-marks.html" class="nav-suggestion"> Marks Section</a>.\n\n<strong>Features:</strong>\n• Subject-wise marks entry\n• Bulk upload via Excel\n• Grade calculation\n• Performance analytics\n• Generate mark sheets\n\n<strong>Deadline:</strong> Submit marks within 7 days of exam!`
            },
            'assignments': {
                keywords: ['assignment', 'homework', 'create assignment', 'manage assignments', 'submissions'],
                answer: ` <strong>Assignments Management</strong>\n\nManage in <a href="/dashboard/teacher-assignments.html" class="nav-suggestion"> Assignments</a>.\n\n<strong>Features:</strong>\n• Create new assignments\n• Set deadlines\n• Review submissions\n• Grade assignments\n• Provide feedback\n• Plagiarism check\n\n<strong>Tip:</strong> Set clear rubrics for fair grading!`
            },
            'notes': {
                keywords: ['notes', 'study material', 'upload notes', 'share materials', 'lecture notes'],
                answer: ` <strong>Study Materials</strong>\n\nUpload in <a href="/dashboard/teacher-notes.html" class="nav-suggestion"> Study Materials</a>.\n\n<strong>Features:</strong>\n• Upload lecture notes (PDF, DOC, PPT)\n• Organize by subject & topic\n• Share with specific batches\n• Track download stats\n• Version control\n\n<strong>Formats:</strong> PDF, DOC, PPT, ZIP (max 50MB)`
            },
            'question bank': {
                keywords: ['question bank', 'questions', 'create questions', 'exam questions', 'quiz'],
                answer: ` <strong>Question Bank</strong>\n\nManage in <a href="/dashboard/teacher-question-bank.html" class="nav-suggestion"> Question Bank</a>.\n\n<strong>Features:</strong>\n• Create MCQ/Descriptive questions\n• Organize by topic & difficulty\n• Generate question papers\n• Auto-shuffle options\n• Import/Export questions\n\n<strong>Tip:</strong> Tag questions with difficulty level for balanced papers!`
            },
            'rubric': {
                keywords: ['rubric', 'grading rubric', 'evaluation criteria', 'create rubric'],
                answer: ` <strong>Rubric Creator</strong>\n\nDesign rubrics in <a href="/dashboard/teacher-rubric-creator.html" class="nav-suggestion"> Rubric Creator</a>.\n\n<strong>Features:</strong>\n• Create custom rubrics\n• Define criteria & point values\n• Save rubric templates\n• Apply to assignments\n• Consistent grading\n\n<strong>Benefit:</strong> Ensures fair & transparent evaluation!`
            },
            'students': {
                keywords: ['students', 'my students', 'class students', 'student list', 'view students'],
                answer: ` <strong>My Students</strong>\n\nView in <a href="/dashboard/teacher-students.html" class="nav-suggestion"> My Students</a>.\n\n<strong>Features:</strong>\n• Student list by class/section\n• Individual student profiles\n• Attendance & marks summary\n• Performance tracking\n• Contact information\n\n<strong>Tip:</strong> Identify struggling students early for intervention!`
            },
            'dashboard': {
                keywords: ['dashboard', 'home', 'overview', 'teacher dashboard'],
                answer: ` <strong>Teacher Dashboard</strong>\n\nGo to <a href="/dashboard/teacher.html" class="nav-suggestion"> Dashboard</a>.\n\n<strong>Quick Overview:</strong>\n• Today's classes\n• Pending submissions to grade\n• Class attendance stats\n• Recent announcements\n• Quick links to all features`
            }
        };
    }

    /**
     * Admin-specific FAQ database
     */
    getAdminFAQ() {
        return {
            'users': {
                keywords: ['users', 'user management', 'add user', 'delete user', 'manage users', 'students', 'teachers'],
                answer: ` <strong>User Management</strong>\n\nManage in <a href="/dashboard/admin-users.html" class="nav-suggestion"> User Management</a>.\n\n<strong>Features:</strong>\n• Add/Edit/Delete users\n• Bulk user import (Excel)\n• Role assignment (Student/Teacher/Admin)\n• Reset passwords\n• View user activity logs\n• Export user data\n\n<strong>Roles:</strong> Student, Teacher, Admin, HOD`
            },
            'approvals': {
                keywords: ['approvals', 'pending', 'approve', 'reject', 'review', 'pending approvals'],
                answer: ` <strong>Approvals</strong>\n\nReview in <a href="/dashboard/admin-approvals.html" class="nav-suggestion"> Approvals</a>.\n\n<strong>Pending Items:</strong>\n• New registrations\n• Leave applications\n• Notes/Material uploads\n• Event requests\n• Fee concessions\n\n<strong>Tip:</strong> Review approvals daily to avoid backlog!`
            },
            'analytics': {
                keywords: ['analytics', 'reports', 'statistics', 'data', 'insights', 'metrics'],
                answer: ` <strong>System Analytics</strong>\n\nView in <a href="/dashboard/admin-analytics.html" class="nav-suggestion"> Analytics</a>.\n\n<strong>Reports:</strong>\n• User statistics & growth\n• Attendance trends\n• Academic performance\n• System usage metrics\n• Department-wise data\n• Custom date ranges\n\n<strong>Export:</strong> PDF, Excel, CSV`
            },
            'announcements': {
                keywords: ['announcement', 'notice', 'broadcast', 'create announcement', 'notify'],
                answer: ` <strong>Announcements</strong>\n\nManage in <a href="/dashboard/admin-announcements.html" class="nav-suggestion"> Announcements</a>.\n\n<strong>Features:</strong>\n• Create announcements\n• Target specific groups\n• Schedule announcements\n• Priority levels (Normal/Important/Urgent)\n• Email notifications\n• Track read status\n\n<strong>Tip:</strong> Use priority wisely - urgent notifications alert users!`
            },
            'departments': {
                keywords: ['department', 'departments', 'add department', 'manage department', 'courses'],
                answer: ` <strong>Departments</strong>\n\nManage in <a href="/dashboard/admin-departments.html" class="nav-suggestion"> Departments</a>.\n\n<strong>Features:</strong>\n• Add/Edit departments\n• Assign HODs\n• Manage courses & programs\n• Set department settings\n• View department statistics`
            },
            'settings': {
                keywords: ['settings', 'configuration', 'system settings', 'preferences', 'setup'],
                answer: ` <strong>System Settings</strong>\n\nConfigure in <a href="/dashboard/admin-settings.html" class="nav-suggestion"> Settings</a>.\n\n<strong>Options:</strong>\n• Academic year setup\n• Grading system config\n• Attendance rules\n• Email templates\n• System preferences\n• Backup & restore`
            },
            'dashboard': {
                keywords: ['dashboard', 'home', 'overview', 'admin dashboard'],
                answer: ` <strong>Admin Dashboard</strong>\n\nGo to <a href="/dashboard/admin.html" class="nav-suggestion"> Dashboard</a>.\n\n<strong>Overview:</strong>\n• Total users & growth\n• Pending approvals count\n• System health status\n• Recent activities\n• Quick action buttons`
            }
        };
    }

    /**
     * Guest/Public page FAQ database
     */
    getGuestFAQ() {
        return {
            'about': {
                keywords: ['about', 'iter', 'soa', 'university', 'college', 'institute', 'what is'],
                answer: `<strong>About ITER, SOA University</strong>\n\nITER (Institute of Technical Education &amp; Research) is a constituent institute of Siksha 'O' Anusandhan (SOA) University, Bhubaneswar.\n\n<strong>Highlights:</strong>\n• NAAC Accredited University\n• Engineering, Computing &amp; Research Programs\n• Central Placement &amp; Career Support\n• Unified Student, Faculty &amp; Admin Workspace\n\n<a href="/#about" class="nav-suggestion">Learn More</a> | <a href="/creator.html" class="nav-suggestion">About Creator</a>`
            },
            'features': {
                keywords: ['features', 'what can', 'capabilities', 'services', 'offerings', 'iterasn hub', 'hub'],
                answer: `<strong>ITERasn hub Features</strong>\n\n<strong>For Students:</strong>\n• Real-time Attendance Tracking &amp; Bunk Calculator\n• Marks, CGPA Projection &amp; Analytics\n• Digital Notes &amp; PYQs\n• Interactive Timetable &amp; Calendar Export\n• Saved Admit Card Snapshot\n• Student Forum, Events &amp; Clubs\n\n<strong>For Teachers:</strong>\n• Assignment Management &amp; Grading\n• Question Bank &amp; Rubric Creator\n• Attendance &amp; Marks Upload\n\n<strong>For Admins:</strong>\n• User Management, Approvals &amp; Announcements\n• System Analytics &amp; Departments\n\n<a href="/#features" class="nav-suggestion">Explore All Features</a>`
            },
            'register': {
                keywords: ['register', 'sign up', 'create account', 'new account', 'join', 'registration'],
                answer: `<strong>Registration Guide</strong>\n\n<strong>Steps to Register:</strong>\n1. Go to <a href="/register.html" class="nav-suggestion">Registration Page</a>\n2. Fill your details (Name, Email, Registration No.)\n3. Choose your role (Student or Teacher)\n4. Create a password (use 6-128 characters for a new account, make it longer and mixed if you can; changing an existing password requires at least 8)\n5. Sign in once your account is ready\n\n<strong>Need help?</strong> Contact: support@iter.ac.in`
            },
            'login': {
                keywords: ['login', 'sign in', 'access', 'portal', 'cant login', 'login problem'],
                answer: `<strong>Login Guide</strong>\n\n<strong>To Login:</strong>\n1. Go to <a href="/login.html" class="nav-suggestion">Login Page</a>\n2. Enter your Registration Number or Email\n3. Enter your Password (or use Google Sign-In)\n4. Click Sign In\n\n<strong>Account Help:</strong>\n• If you need a password reset, contact your Admin Office (Block A) or IT Helpdesk (+91-674-2350171).`
            },
            'placement': {
                keywords: ['placement', 'job', 'career', 'recruitment', 'companies', 'package'],
                answer: ` <strong>Placements at ITER</strong>\n\n<strong>Statistics:</strong>\n• 95%+ Placement Rate\n• Highest Package: 30+ LPA\n• Average Package: 8+ LPA\n• 200+ Recruiting Companies\n\n<strong>Top Recruiters:</strong>\nGoogle, Microsoft, Amazon, Adobe, TCS, Infosys, Wipro, and many more!\n\n<a href="/#academics" class="nav-suggestion"> View Details</a>`
            },
            'contact': {
                keywords: ['contact', 'phone', 'email', 'address', 'reach', 'help', 'support'],
                answer: ` <strong>Contact Information</strong>\n\n<strong>ITER, SOA University</strong>\n\n <strong>Address:</strong>\nJagamohan Nagar, Khandagiri\nBhubaneswar, Odisha 751030\n\n <strong>Email:</strong>\ninfo@iter.ac.in\nadmissions@iter.ac.in\n\n <strong>Phone:</strong>\n+91-674-2350171\n+91-674-2351006\n\n<a href="/#contact" class="nav-suggestion"> View Location</a>`
            },
            'academics': {
                keywords: ['academics', 'courses', 'programs', 'branches', 'departments', 'btech', 'mtech'],
                answer: ` <strong>Academic Programs</strong>\n\n<strong>Undergraduate (B.Tech):</strong>\n• Computer Science & Engineering\n• Electronics & Communication\n• Mechanical Engineering\n• Civil Engineering\n• Electrical Engineering\n• Information Technology\n• And more...\n\n<strong>Postgraduate:</strong>\n• M.Tech (Various Specializations)\n• MBA\n• Ph.D.\n\n<a href="/#academics" class="nav-suggestion"> View All Programs</a>`
            }
        };
    }

    /**
     * Common FAQ for all users
     */
    getCommonFAQ() {
        return {
            'help': {
                keywords: ['help', 'support', 'issue', 'problem', 'not working'],
                answer: `<strong>Need Help?</strong>\n\n<strong>Contact Options:</strong>\n• Email: support@iter.ac.in\n• Helpdesk: +91-674-2350171\n• Admin Office (Block A)\n\n<strong>Common Issues:</strong>\n• Login problems: Contact IT Helpdesk or Admin Office\n• Missing SOA data: Reconnect via Connect SOA Portal\n• Page not loading: Hard refresh (Ctrl+Shift+R) and check internet`
            },
            'password': {
                keywords: ['password', 'forgot password', 'reset', 'login issue', 'change password'],
                answer: `<strong>Password Help</strong>\n\n<strong>Change Password (Signed In):</strong>\n• Open your top-right Profile Menu -> Settings -> Change Password\n\n<strong>Forgot Password?</strong>\n• Contact your Department Admin or IT Helpdesk (+91-674-2350171) to issue a reset.`
            }
        };
    }

    /**
     * Navigate to a URL using encoded navigation
     * @param {string} url - URL to navigate to
     */
    navigateToUrl(url) {
        if (window.LinkEncoding && typeof window.LinkEncoding.navigateTo === 'function') {
            window.LinkEncoding.navigateTo(url);
        } else {
            window.location.href = url;
        }
    }

    init() {
        this.initChatViewportHeightTracking();
        this.createChatbotUI();
        this.attachEventListeners();
        this.addWelcomeMessage();
    }

    createChatbotUI() {
        // Create toggle button
        this.toggleBtn = document.createElement('button');
        this.toggleBtn.type = 'button';
        this.toggleBtn.className = 'chatbot-toggle';
        this.toggleBtn.innerHTML = '<span class="chatbot-toggle-icon">'
            + '<svg class="cti-chat" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>'
            + '<svg class="cti-close" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>'
            + '</span>';
        this.toggleBtn.title = 'Chat with ITER Assistant';
        this.toggleBtn.setAttribute('aria-label', 'Chat with ITER Assistant');
        this.toggleBtn.setAttribute('aria-expanded', 'false');
        document.body.appendChild(this.toggleBtn);

        // Role-specific placeholder text
        const placeholders = {
            student: 'Ask about attendance, marks, notes...',
            teacher: 'Ask about attendance, marks, assignments...',
            admin: 'Ask about users, approvals, analytics...',
            guest: 'Ask about ITER, features, registration...'
        };

        // Create chatbot container
        this.container = document.createElement('div');
        this.container.className = 'chatbot-container';
        this.container.setAttribute('role', 'dialog');
        this.container.setAttribute('aria-label', 'ITER Assistant Chat');
        // Closed panel (opacity:0 in CSS) must leave the tab order and the
        // accessibility tree — inert + aria-hidden until open() removes them.
        this.container.setAttribute('aria-hidden', 'true');
        this.container.setAttribute('inert', '');
        // No maxlength on the input: browsers silently truncate an over-long
        // paste at the cap, hiding the excess. sendMessage() instead keeps the
        // draft and explains the 2000-char limit (CHAT_MAX_MESSAGE_LENGTH).
        this.container.innerHTML = `
            <div class="chatbot-header">
                <div class="chatbot-header-info">
                    <div class="chatbot-avatar" aria-hidden="true">IA</div>
                    <div>
                        <h4 class="chatbot-title">ITER Assistant</h4>
                        <div class="chatbot-status">
                            <span class="chatbot-status-dot" id="chatbotStatusDot"></span>
                            <span class="chatbot-status-text" id="chatbotStatusText">Online - ${this.getRoleLabel()} Mode</span>
                        </div>
                    </div>
                </div>
                <div class="chatbot-header-actions">
                    <button type="button" class="quick-action-btn chatbot-clear" id="chatbotClear" title="Clear chat" aria-label="Clear chat">Clear</button>
                    <button type="button" class="chatbot-close" title="Close chat" aria-label="Close chat"></button>
                </div>
            </div>
            <div class="chatbot-messages" id="chatbotMessages" aria-live="polite"></div>
            <div class="chatbot-quick-actions" id="chatbotQuickActions"></div>
            <div class="chatbot-input-area">
                <textarea class="chatbot-input" id="chatbotInput" rows="1" enterkeyhint="send"
                    placeholder="${placeholders[this.userRole] || placeholders.guest}"
                    aria-label="Message ITER Assistant"></textarea>
                <button type="button" class="chatbot-stop" id="chatbotStop" title="Stop generating" aria-label="Stop generating" hidden>Stop</button>
                <button type="button" class="chatbot-send" id="chatbotSend" title="Send message" aria-label="Send message"></button>
            </div>
            <div class="chatbot-char-counter" id="chatbotCharCounter" aria-live="polite" hidden></div>
        `;
        document.body.appendChild(this.container);

        // Store references
        this.messagesContainer = document.getElementById('chatbotMessages');
        this.input = document.getElementById('chatbotInput');
        this.quickActionsContainer = document.getElementById('chatbotQuickActions');
        this.sendBtn = document.getElementById('chatbotSend');
        this.stopBtn = document.getElementById('chatbotStop');
        this.statusDot = document.getElementById('chatbotStatusDot');
        this.statusTextEl = document.getElementById('chatbotStatusText');
        this.clearBtn = document.getElementById('chatbotClear');
        this.charCounter = document.getElementById('chatbotCharCounter');
        this.updateStatusDisplay();

        // Populate quick actions
        this.renderQuickActions();
    }

    getRoleLabel() {
        const labels = {
            student: 'Student',
            teacher: 'Teacher',
            admin: 'Admin',
            guest: 'Guest'
        };
        return labels[this.userRole] || labels.guest;
    }

    renderQuickActions() {
        if (!this.quickActionsContainer) return;
        this.quickActionsContainer.innerHTML = (this.quickActions || []).map(action => {
            if (action && action.href) {
                return `<a class="quick-action-btn" href="${esc(String(action.href))}">${esc(String(action.text || ''))}</a>`;
            }
            return `<button type="button" class="quick-action-btn" data-query="${esc(String((action && action.query) || ''))}">${esc(String((action && action.text) || ''))}</button>`;
        }).join('');
    }

    // Header status: honest dot + text driven by navigator.onLine (wired to
    // window online/offline in attachEventListeners) and by whether the last
    // answer bubble reported the AI as unavailable. Offline wins over the
    // AI-unavailable flag; any 'ai' answer bubble clears the flag (see
    // addMessage). No refs (prototype-built bots) -> no-op.
    updateStatusDisplay() {
        const textEl = this.statusTextEl
            || (this.container && typeof this.container.querySelector === 'function'
                ? this.container.querySelector('.chatbot-status-text') : null);
        const dotEl = this.statusDot
            || (this.container && typeof this.container.querySelector === 'function'
                ? this.container.querySelector('.chatbot-status-dot') : null);
        if (!textEl && !dotEl) return;
        const isOnline = (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean')
            ? true : navigator.onLine;
        const aiDown = Boolean(this._aiUnavailable);
        const down = !isOnline || aiDown;
        if (textEl) {
            textEl.textContent = !isOnline
                ? 'Offline — portal help only'
                : (aiDown ? 'AI unavailable — portal help only' : `Online - ${this.getRoleLabel()} Mode`);
        }
        if (dotEl && dotEl.classList && typeof dotEl.classList.toggle === 'function') {
            dotEl.classList.toggle('chatbot-status-dot-offline', down);
        }
        if (dotEl && dotEl.style) {
            dotEl.style.background = down ? 'var(--color-muted)' : '';
        }
    }

    // Character counter: hidden until the draft passes CHAT_COUNTER_THRESHOLD,
    // then "n/2000" (raw draft length, matching what sendMessage checks).
    updateCharCounter() {
        const counter = this.charCounter
            || (this.container && typeof this.container.querySelector === 'function'
                ? this.container.querySelector('.chatbot-char-counter') : null)
            || (typeof document !== 'undefined' ? document.getElementById('chatbotCharCounter') : null);
        if (!counter) return;
        const len = (this.input && this.input.value != null) ? String(this.input.value).length : 0;
        if (len > CHAT_COUNTER_THRESHOLD) {
            counter.hidden = false;
            counter.textContent = `${len}/${CHAT_MAX_MESSAGE_LENGTH}`;
        } else {
            counter.hidden = true;
            counter.textContent = '';
        }
    }

    // Auto-grow the textarea to fit its content (capped). No-op for non-textarea
    // inputs (older test fixtures) and when scrollHeight is unavailable (jsdom).
    autoGrowInput() {
        const el = this.input;
        if (!el || !el.style || (el.tagName && el.tagName !== 'TEXTAREA')) return;
        el.style.height = 'auto';
        const scrollHeight = el.scrollHeight || 0;
        if (scrollHeight > 0) {
            el.style.height = `${Math.min(scrollHeight, CHAT_INPUT_MAX_HEIGHT_PX)}px`;
        }
    }

    // --chat-vvh hook (chatbot.css @supports): publish the live visual
    // viewport height so the panel max-height keeps the input above the
    // mobile keyboard. No visualViewport (jsdom, older engines): no-op and
    // the CSS vh/dvh fallbacks apply.
    updateChatViewportHeight() {
        try {
            const viewport = (typeof window !== 'undefined') ? window.visualViewport : null;
            if (!viewport || typeof viewport.height !== 'number'
                || !Number.isFinite(viewport.height) || viewport.height < 0) return;
            const rootStyle = (typeof document !== 'undefined' && document.documentElement)
                ? document.documentElement.style : null;
            if (!rootStyle || typeof rootStyle.setProperty !== 'function') return;
            rootStyle.setProperty('--chat-vvh', `${viewport.height}px`);
        } catch (_) { /* best-effort: the vh/dvh CSS fallbacks still apply */ }
    }

    // rAF-throttled update: visualViewport resize/scroll can fire far more
    // often than frames. Falls back to an immediate update without rAF.
    scheduleChatViewportHeightUpdate() {
        try {
            if (this._chatViewportUpdatePending) return;
            const raf = (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
                ? window.requestAnimationFrame.bind(window)
                : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
            if (!raf) {
                this.updateChatViewportHeight();
                return;
            }
            this._chatViewportUpdatePending = true;
            raf(() => {
                this._chatViewportUpdatePending = false;
                this.updateChatViewportHeight();
            });
        } catch (_) {
            this._chatViewportUpdatePending = false;
            this.updateChatViewportHeight();
        }
    }

    // Publish --chat-vvh now and keep it live on visualViewport resize/scroll
    // (passive). Idempotent, so init(), attachEventListeners(), and open()
    // can all call it — including prototype-built instances. If
    // visualViewport is absent at first call, registration is retried on the
    // next call (e.g. open()). Page-lifetime: no cleanup, per spec.
    initChatViewportHeightTracking() {
        try {
            this.updateChatViewportHeight();
            if (!this._chatViewportChangeHandler) {
                this._chatViewportChangeHandler = () => this.scheduleChatViewportHeightUpdate();
            }
            const viewport = (typeof window !== 'undefined') ? window.visualViewport : null;
            if (!this._chatViewportTracking && viewport
                && typeof viewport.addEventListener === 'function') {
                viewport.addEventListener('resize', this._chatViewportChangeHandler, { passive: true });
                viewport.addEventListener('scroll', this._chatViewportChangeHandler, { passive: true });
                this._chatViewportTracking = true;
            }
            // Fallback for engines/mocks that only fire window resize.
            if (!this._chatViewportWindowTracking
                && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
                window.addEventListener('resize', this._chatViewportChangeHandler, { passive: true });
                this._chatViewportWindowTracking = true;
            }
        } catch (_) { /* best-effort: opening the panel still works */ }
    }

    attachEventListeners() {
        this.toggleBtn.addEventListener('click', () => this.toggle());
        this.container.querySelector('.chatbot-close').addEventListener('click', () => this.close());
        document.getElementById('chatbotSend').addEventListener('click', () => this.sendMessage());
        if (this.stopBtn) {
            this.stopBtn.addEventListener('click', () => this.stopRequest());
        }
        const clearBtnEl = this.clearBtn || document.getElementById('chatbotClear');
        if (clearBtnEl) {
            clearBtnEl.addEventListener('click', () => this.clearChat());
        }

        // Connectivity changes repaint the header status (honest Online/Offline).
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('online', () => this.updateStatusDisplay());
            window.addEventListener('offline', () => this.updateStatusDisplay());
        }

        // --chat-vvh: live visual-viewport height for the panel max-height
        // (init path: constructor -> init -> attachEventListeners). No-op
        // without visualViewport (jsdom); retried from open().
        this.initChatViewportHeightTracking();

        if (this.input && typeof this.input.addEventListener === 'function') {
            this.input.addEventListener('keydown', (e) => {
                // Textarea: Enter sends, Shift+Enter inserts a newline (default).
                // Ignore Enter that merely confirms an IME composition (the
                // composed text is not ready to send yet).
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    this.sendMessage();
                }
            });
            this.input.addEventListener('input', () => {
                this.autoGrowInput();
                this.updateCharCounter();
            });
        }

        this.quickActionsContainer.addEventListener('click', (e) => {
            const actionEl = (e.target && typeof e.target.closest === 'function')
                ? e.target.closest('.quick-action-btn') : null;
            if (!actionEl || this.isLoading) return;
            // Link actions (e.g. student-only "Study tools"): navigate like the
            // in-bubble dashboard links — encoded nav, login bounce when signed out.
            if (actionEl.tagName === 'A' || actionEl.dataset.href) {
                const href = actionEl.getAttribute && actionEl.getAttribute('href');
                if (!href) return;
                e.preventDefault();
                if (href.startsWith('/dashboard/') || href.includes('/dashboard/')) {
                    if (!this.isAuthenticated()) {
                        try {
                            sessionStorage.setItem('loginRedirect', href);
                            sessionStorage.setItem('loginMessage', 'Please log in to access this feature.');
                        } catch (err) { /* ignore storage errors */ }
                        this.navigateToUrl('/login.html');
                        return;
                    }
                }
                this.navigateToUrl(href);
                return;
            }
            const query = actionEl.dataset ? actionEl.dataset.query : null;
            if (!query) return;
            this.input.value = query;
            this.sendMessage();
        });

        // Bubble actions: Copy (bot bubbles) and Retry (unavailable bubbles).
        this.messagesContainer.addEventListener('click', (e) => {
            if (!e.target || typeof e.target.closest !== 'function') return;
            const retryBtn = e.target.closest('.chat-retry-btn');
            if (retryBtn) {
                e.preventDefault();
                // Per-bubble binding: resend the prompt that produced THIS
                // bubble (stored on its dataset at creation), not whatever
                // lastUserMessage happens to hold now. A bubble with no
                // stored prompt passes '' (authoritative no-op) instead of
                // falling back to the latest message; only a button outside
                // any bubble (undefined) keeps the direct-call fallback.
                const bubble = (typeof retryBtn.closest === 'function')
                    ? retryBtn.closest('.chat-message') : null;
                const bound = bubble
                    ? (bubble.dataset && typeof bubble.dataset.retryMessage === 'string'
                        ? bubble.dataset.retryMessage : '')
                    : undefined;
                this.retryLastMessage(bound);
                return;
            }
            const copyBtn = e.target.closest('.chat-copy-btn');
            if (copyBtn) {
                e.preventDefault();
                const bubble = copyBtn.closest('.chat-message');
                this.copyBubbleText(bubble, copyBtn);
            }
        });

        // Event delegation for FAQ items in messages (using data-query attribute)
        this.messagesContainer.addEventListener('click', (e) => {
            const item = e.target.closest('.faq-item');
            if (item && item.dataset.query) {
                if (this.isLoading) {
                    this.showLoadingNotice();
                    return;
                }
                this.input.value = item.dataset.query;
                this.sendMessage();
            }
        });

        this.messagesContainer.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const item = e.target.closest('.faq-item');
            if (item && item.dataset.query) {
                e.preventDefault();
                if (this.isLoading) {
                    this.showLoadingNotice();
                    return;
                }
                this.input.value = item.dataset.query;
                this.sendMessage();
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.isComposing) return;
            // Only the open panel claims Escape — a closed panel must not stop
            // a background request or steal Escape from the page/modal under it.
            if (!this.isOpen) return;
            // First Escape stops an in-flight request; a second Escape closes
            // the panel — including a second press while the aborted request
            // is still settling (_stopRequested already set).
            if (this.isLoading && !this._stopRequested) {
                e.preventDefault();
                this.stopRequest();
            } else {
                e.preventDefault();
                this.close();
            }
        });

        // SECURITY: Intercept clicks on dashboard links within chatbot
        // Redirect unauthenticated users to login page instead
        this.messagesContainer.addEventListener('click', (e) => {
            const link = e.target.closest('a');
            if (link && link.getAttribute('href')) {
                // Let modified clicks (new tab/window) fall through to the browser
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

                const href = link.getAttribute('href');
                // Check if this is a dashboard link
                if (href.startsWith('/dashboard/') || href.includes('/dashboard/')) {
                    // Verify user is authenticated before allowing navigation
                    if (!this.isAuthenticated()) {
                        e.preventDefault();
                        e.stopPropagation();
                        // Store intended destination for post-login redirect
                        try {
                            sessionStorage.setItem('loginRedirect', href);
                            sessionStorage.setItem('loginMessage', 'Please log in to access this feature.');
                        } catch (err) {
                            // Ignore storage errors
                        }
                        // Redirect to login using encoded URL
                        this.navigateToUrl('/login.html');
                        return;
                    }
                    // User is authenticated - navigate with encoded URL
                    e.preventDefault();
                    e.stopPropagation();
                    this.navigateToUrl(href);
                    return;
                }
                // For non-dashboard links, use encoded navigation
                if (!href.startsWith('#') && !href.startsWith('http') && !href.startsWith('mailto') && !href.startsWith('tel')) {
                    e.preventDefault();
                    this.navigateToUrl(href);
                }
            }
        });

        document.addEventListener('click', (e) => {
            if (this.isOpen && 
                !this.container.contains(e.target) && 
                !this.toggleBtn.contains(e.target)) {
                this.close();
            }
        });
    }

    toggle() {
        // Delegate so aria-expanded stays in sync (toggle() previously flipped
        // classes without ever updating aria-expanded).
        if (this.isOpen) {
            this.close();
        } else {
            this.open();
        }
    }

    open() {
        this.initChatViewportHeightTracking();
        this.isOpen = true;
        if (this.container) {
            this.container.classList.add('active');
            this.container.removeAttribute('aria-hidden');
            this.container.removeAttribute('inert');
        }
        if (this.toggleBtn) {
            this.toggleBtn.classList.add('active');
            this.toggleBtn.setAttribute('aria-expanded', 'true');
        }
        if (this.input && typeof this.input.focus === 'function') this.input.focus();
    }

    close() {
        this.isOpen = false;
        if (this.toggleBtn) {
            this.toggleBtn.classList.remove('active');
            this.toggleBtn.setAttribute('aria-expanded', 'false');
        }
        if (!this.container) return;
        this.container.classList.remove('active');
        // Return focus to the toggle when it would otherwise be stranded
        // inside the now-hidden panel; never steal focus from elsewhere.
        const active = (typeof document !== 'undefined') ? document.activeElement : null;
        if (this.toggleBtn && active && this.container.contains(active)
            && typeof this.toggleBtn.focus === 'function') {
            try { this.toggleBtn.focus(); } catch (_) { /* focus is best-effort */ }
        }
        this.container.setAttribute('aria-hidden', 'true');
        this.container.setAttribute('inert', '');
    }

    // Clear chat (header button, no confirm): empties DOM + in-memory history,
    // restores the input, and re-adds the welcome bubble as the fresh start.
    // Bumping _chatGeneration makes any in-flight reply stale-suppressed in
    // sendMessage (its finally still resets loading/typing via the seq check).
    clearChat() {
        if (this.isLoading) this.stopRequest();
        this._chatGeneration = (this._chatGeneration || 0) + 1;
        this.messages = [];
        this.lastUserMessage = null;
        this._lastResponseSource = null;
        this._loadingNoticeShown = false;
        this._aiUnavailable = false;
        if (this.messagesContainer) this.messagesContainer.innerHTML = '';
        this.hideTypingIndicator();
        if (this.input) {
            this.input.value = '';
            this.autoGrowInput();
        }
        this.updateCharCounter();
        this.updateStatusDisplay();
        this.addWelcomeMessage();
    }

    addWelcomeMessage() {
        const welcomeMessages = {
            student: `Hello! I'm your ITER Assistant.\n\n<strong>As a Student, I can help you with:</strong>\n• Check attendance &amp; marks\n• Find study materials &amp; PYQs\n• Help solve questions\n• View timetable &amp; schedules\n• Explore events &amp; clubs\n• Hostel &amp; mess info\n\nJust type your question or click a quick action below!`,
            
            teacher: `Hello! I'm your ITER Assistant.\n\n<strong>As a Teacher, I can help you with:</strong>\n• Mark student attendance\n• Upload &amp; manage marks\n• Create assignments\n• Upload study materials\n• Manage question bank\n• View student details\n\nHow can I assist you today?`,
            
            admin: `Hello! I'm your ITER Assistant.\n\n<strong>As an Admin, I can help you with:</strong>\n• Manage users &amp; roles\n• Review pending approvals\n• View system analytics\n• Create announcements\n• Manage departments\n• System configuration\n\nWhat would you like to do?`,
            
            guest: `Welcome to ITERasn hub!\n\n<strong>I can help you learn about:</strong>\n• About ITER &amp; SOA University\n• ITERasn hub features &amp; capabilities\n• How to register &amp; login\n• Placements &amp; academic programs\n• Contact information\n\nAsk me anything about ITERasn hub!`
        };

        this.addMessage(welcomeMessages[this.userRole] || welcomeMessages.guest, 'bot', 'portal');
    }

    // Plain-text form of a rendered bubble, for bounded in-memory history.
    plainText(html) {
        const raw = String(html == null ? '' : html);
        if (typeof document === 'undefined') {
            return raw.replace(/<[^>]*>/g, '').trim();
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = raw;
        return (tmp.textContent || '').trim();
    }

    recordMessage(sender, html) {
        if (!Array.isArray(this.messages)) this.messages = [];
        const content = this.plainText(html).slice(0, 500);
        if (!content) return;
        this.messages.push({ role: sender === 'user' ? 'user' : 'assistant', content });
        // Bounded: drop oldest turns so a long session cannot grow without limit.
        while (this.messages.length > CHAT_HISTORY_LIMIT) {
            this.messages.shift();
        }
    }

    // source: 'ai' | 'portal' | 'offline' | 'unavailable' | 'notice' (bot only).
    // Every bot bubble gets a small source tag; unavailable bubbles also get a
    // Retry button bound to the originating user prompt and every bot bubble a
    // Copy button. retryMessage (4th arg, passed by sendMessage) is that
    // prompt; when omitted, lastUserMessage is snapshotted at creation time.
    // It lives only in dataset (property assignment, never innerHTML) so it
    // cannot contaminate recorded history or bubble textContent/Copy output.
    addMessage(text, sender, source, retryMessage) {
        const safeSender = sender === 'user' ? 'user' : 'bot';
        // Never render a blank bubble (empty/whitespace provider replies, errors).
        const wasBlank = !(typeof text === 'string' && text.trim());
        const html = !wasBlank
            ? text
            : (safeSender === 'user' ? '' : 'Sorry, something went wrong. Please try again.');
        if (!html) return;
        this.recordMessage(safeSender, html);
        if (!this.messagesContainer || typeof document === 'undefined') return;
        // Decide stickiness BEFORE appending: appending grows scrollHeight,
        // so measuring afterwards would look "scrolled up" even at the bottom.
        const stick = safeSender === 'user' || this._isNearBottom();
        const messageDiv = document.createElement('div');
        messageDiv.className = `chat-message ${safeSender}`;
        messageDiv.innerHTML = html;
        if (safeSender === 'bot') {
            const resolvedSource = wasBlank
                ? 'unavailable'
                : (CHAT_SOURCE_LABELS[source] ? source : 'portal');
            messageDiv.dataset.source = resolvedSource;
            const tag = document.createElement('div');
            tag.className = 'chat-source-tag';
            tag.textContent = CHAT_SOURCE_LABELS[resolvedSource];
            messageDiv.appendChild(tag);
            const actions = document.createElement('div');
            actions.className = 'chat-bubble-actions';
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'quick-action-btn chat-copy-btn';
            copyBtn.textContent = 'Copy';
            copyBtn.setAttribute('aria-label', 'Copy message');
            actions.appendChild(copyBtn);
            if (resolvedSource === 'unavailable') {
                const retryText = (typeof retryMessage === 'string' && retryMessage)
                    ? retryMessage
                    : (typeof this.lastUserMessage === 'string' ? this.lastUserMessage : '');
                if (retryText && messageDiv.dataset) {
                    try { messageDiv.dataset.retryMessage = retryText; } catch (_) { /* dataset-less fake DOM */ }
                }
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'quick-action-btn chat-retry-btn';
                retryBtn.textContent = 'Retry';
                retryBtn.setAttribute('aria-label', 'Retry last message');
                actions.appendChild(retryBtn);
            }
            messageDiv.appendChild(actions);
            if (resolvedSource === 'ai') this._aiUnavailable = false;
            else if (resolvedSource === 'unavailable') this._aiUnavailable = true;
            this.updateStatusDisplay();
        }
        this.messagesContainer.appendChild(messageDiv);
        // Bound the DOM too, not just the history array.
        const bubbles = this.messagesContainer.querySelectorAll('.chat-message');
        for (let i = 0; i < bubbles.length - 100; i++) {
            bubbles[i].remove();
        }
        this.scrollToBottom(stick);
    }

    showTypingIndicator() {
        if (!this.messagesContainer || typeof document === 'undefined') return;
        this.hideTypingIndicator();
        const indicator = document.createElement('div');
        indicator.className = 'typing-indicator';
        indicator.id = 'typingIndicator';
        indicator.setAttribute('role', 'status');
        indicator.setAttribute('aria-label', 'ITER Assistant is typing');
        indicator.innerHTML = '<span></span><span></span><span></span>';
        this.typingIndicator = indicator;
        const stick = this._isNearBottom();
        this.messagesContainer.appendChild(indicator);
        this.scrollToBottom(stick);
    }

    hideTypingIndicator() {
        if (this.typingIndicator) {
            this.typingIndicator.remove();
            this.typingIndicator = null;
            return;
        }
        const indicator = (typeof document !== 'undefined') ? document.getElementById('typingIndicator') : null;
        if (indicator) indicator.remove();
    }

    // Staged waiting text (sendMessage schedules it after CHAT_STAGED_WAITING_MS):
    // labels the existing typing indicator instead of adding a live region.
    // Idempotent — a second call updates the same label span.
    showStagedWaitingText() {
        if (!this.typingIndicator || typeof document === 'undefined') return;
        let label = (typeof this.typingIndicator.querySelector === 'function')
            ? this.typingIndicator.querySelector('.typing-label') : null;
        if (!label) {
            label = document.createElement('span');
            label.className = 'typing-label';
            this.typingIndicator.appendChild(label);
        }
        label.textContent = CHAT_STAGED_WAITING_TEXT;
        if (typeof this.typingIndicator.setAttribute === 'function') {
            this.typingIndicator.setAttribute('aria-label', CHAT_STAGED_WAITING_TEXT);
        }
    }

    // True when the reader is already at (or near) the latest message.
    // Layout values are 0 in jsdom / untouched panels, which reads as "at
    // bottom" — the historical behaviour — so existing callers still stick.
    _isNearBottom() {
        const el = this.messagesContainer;
        if (!el) return true;
        const distance = (el.scrollHeight || 0) - (el.scrollTop || 0) - (el.clientHeight || 0);
        return distance <= 80;
    }

    scrollToBottom(force) {
        if (!this.messagesContainer) return;
        // Without an explicit stick decision (legacy callers), only scroll
        // when the reader is already near the bottom — never yank someone
        // who scrolled up to re-read history.
        if (!force && !this._isNearBottom()) return;
        this.messagesContainer.scrollTop = this.messagesContainer.scrollHeight;
    }

    // Reflect loading state: Stop visible, Send/quick-actions disabled. The text
    // input stays enabled so the user can compose the next message.
    setLoadingUi(loading) {
        if (this.sendBtn) this.sendBtn.disabled = Boolean(loading);
        if (this.stopBtn) this.stopBtn.hidden = !loading;
        if (this.clearBtn) this.clearBtn.disabled = Boolean(loading);
        if (this.quickActionsContainer && typeof this.quickActionsContainer.querySelectorAll === 'function') {
            this.quickActionsContainer.querySelectorAll('.quick-action-btn').forEach(btn => {
                if (btn.tagName === 'A') {
                    if (loading) btn.setAttribute('aria-disabled', 'true');
                    else if (typeof btn.removeAttribute === 'function') btn.removeAttribute('aria-disabled');
                } else {
                    btn.disabled = Boolean(loading);
                }
            });
        }
    }

    // Cancel the in-flight request (Stop button / first Escape). The aborted
    // fetch settles sendMessage(), which resets loading state in its finally.
    stopRequest() {
        if (!this.isLoading) return;
        this._stopRequested = true;
        if (this.abortController) {
            try { this.abortController.abort(); } catch (_) { /* already settled */ }
        }
    }

    getStoppedResponse() {
        return 'Stopped — your request was cancelled. Ask me anything else whenever you are ready.';
    }

    // Send attempted while a request is in flight: the draft stays in the
    // input (nothing is lost), but say so once per in-flight request instead
    // of silently ignoring Enter / a FAQ tap. Reset in sendMessage's finally.
    showLoadingNotice() {
        if (this._loadingNoticeShown) return;
        this._loadingNoticeShown = true;
        this.addMessage("I'm still answering your previous message — please wait for that reply, then send this one.", 'bot', 'notice');
    }

    // Retry on an error/unavailable bubble: re-send THAT bubble's originating
    // user prompt through the normal send path (input restored first, so
    // guards apply). A string argument is authoritative ('' = bubble with no
    // stored prompt -> no-op, never the latest message); omitted (direct
    // calls) falls back to lastUserMessage for backward compatibility.
    // Loading-guarded first, so a click during an in-flight request shows
    // the loading notice and leaves any draft in the input untouched.
    retryLastMessage(message) {
        if (this.isLoading) {
            this.showLoadingNotice();
            return;
        }
        const text = (typeof message === 'string') ? message : this.lastUserMessage;
        if (!text) return;
        if (this.input) this.input.value = text;
        this.sendMessage();
    }

    // Copy a bubble's readable text (source tag + action buttons excluded).
    // navigator.clipboard first; textarea-select + execCommand fallback.
    // Copied text is only ever assigned to a textarea value — never innerHTML.
    copyBubbleText(bubble, btn) {
        const done = (ok) => {
            if (btn) {
                btn.textContent = ok ? 'Copied' : 'Copy failed';
                setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
            }
            return ok;
        };
        if (!bubble || typeof document === 'undefined') return Promise.resolve(done(false));
        let text = '';
        try {
            const clone = bubble.cloneNode(true);
            if (typeof clone.querySelectorAll === 'function') {
                clone.querySelectorAll('.chat-source-tag, .chat-bubble-actions').forEach(node => node.remove());
            }
            text = String((clone.innerText != null ? clone.innerText : clone.textContent) || '').trim();
        } catch (_) {
            return Promise.resolve(done(false));
        }
        const fallbackCopy = () => {
            let area = null;
            try {
                area = document.createElement('textarea');
                area.value = text;
                area.setAttribute('readonly', '');
                if (area.style) { area.style.position = 'fixed'; area.style.opacity = '0'; }
                document.body.appendChild(area);
                area.select();
                return typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
            } catch (_) {
                return false;
            } finally {
                if (area && typeof area.remove === 'function') area.remove();
            }
        };
        const nav = (typeof navigator !== 'undefined') ? navigator : null;
        if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
            return nav.clipboard.writeText(text).then(() => done(true)).catch(() => Promise.resolve(done(fallbackCopy())));
        }
        return Promise.resolve(done(fallbackCopy()));
    }

    // getResponse() returns a plain string (existing callers/tests), so the
    // provenance rides along here for sendMessage() to tag the bubble with.
    _withSource(source, text) {
        this._lastResponseSource = source;
        return text;
    }

    // Access token via APP.Storage when available, else the raw localStorage
    // entry (JSON-stringified or plain). isAuthenticated() already reads
    // localStorage directly; the AI call should not depend on main.js alone.
    getAccessToken() {
        try {
            if (typeof window !== 'undefined' && window.APP && APP.Storage && typeof APP.Storage.get === 'function') {
                const token = APP.Storage.get('accessToken');
                if (typeof token === 'string' && token.trim().length > 0) return token.trim();
            }
        } catch (_) { /* fall through to localStorage */ }
        try {
            let raw = localStorage.getItem('accessToken');
            if (raw) {
                try {
                    const parsed = JSON.parse(raw);
                    if (typeof parsed === 'string') raw = parsed;
                } catch (_) { /* plain (non-JSON) token */ }
            }
            if (raw && String(raw).trim().length > 0) return String(raw).trim();
        } catch (_) { /* storage unavailable */ }
        return null;
    }

    // Bounded recent turns appended to the API `context` (server caps it at
    // 1000 chars). The current user turn is sent as `message`, so exclude it.
    buildConversationContext(baseContext, currentMessage) {
        const base = String(baseContext || '').slice(0, CHAT_CONTEXT_LIMIT);
        const history = (Array.isArray(this.messages) ? this.messages.slice() : []);
        const last = history[history.length - 1];
        // recordMessage() stores plain text sliced to 500 chars, so compare
        // against that stored form — a >500-char current turn otherwise fails
        // the equality, stays in history, and is sent twice (as `message`
        // and again inside `context`).
        const currentStored = currentMessage ? String(currentMessage).trim().slice(0, 500) : '';
        if (last && last.role === 'user' && currentStored && last.content === currentStored) {
            history.pop();
        }
        const turns = history.slice(-10).map(turn =>
            `${turn.role === 'user' ? 'User' : 'Assistant'}: ${String(turn.content || '').slice(0, 280)}`
        );
        if (!turns.length) return base;
        const header = '\nRecent conversation:\n';
        const budget = Math.max(0, CHAT_CONTEXT_LIMIT - base.length - header.length);
        if (budget <= 0) return base;
        let joined = turns.join('\n');
        if (joined.length > budget) {
            joined = joined.slice(joined.length - budget);
            // Drop the partial first line left by the slice so history does
            // not start mid-word / mid-turn ("…ssistant: …").
            const firstBreak = joined.indexOf('\n');
            if (firstBreak >= 0) joined = joined.slice(firstBreak + 1);
        }
        return joined ? `${base}${header}${joined}` : base;
    }

    async sendMessage() {
        const rawValue = (this.input && this.input.value != null) ? String(this.input.value) : '';
        const message = rawValue.trim();
        if (!message) return;

        // Server rejects >2000 chars with a 400. Keep the draft and explain,
        // instead of silently dropping the send or showing a generic error.
        // Checked before the loading guard so an over-long draft gets this
        // explanation even while a reply is still in flight.
        if (message.length > CHAT_MAX_MESSAGE_LENGTH) {
            this.updateCharCounter();
            this.addMessage(`That message is longer than ${CHAT_MAX_MESSAGE_LENGTH} characters. Please shorten it and send again — your text is still in the box below.`, 'bot', 'notice');
            return;
        }

        // Send-while-loading: keep the draft in the input and explain once,
        // instead of silently swallowing Enter / a send tap.
        if (this.isLoading) {
            this.showLoadingNotice();
            return;
        }

        this.lastUserMessage = message;
        this.addMessage(this.escapeHtml(message), 'user');
        if (this.input) {
            this.input.value = '';
            this.autoGrowInput();
            this.updateCharCounter();
        }
        this.isLoading = true;
        this._requestSeq = (this._requestSeq || 0) + 1;
        const seq = this._requestSeq;
        const generation = this._chatGeneration || 0;
        this._lastResponseSource = null;
        this._stopRequested = false;
        const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        this.abortController = controller;
        // Hard timeout: a hung provider must never leave the typing indicator
        // spinning (and isLoading blocking every later send) forever.
        const timeoutId = controller
            ? setTimeout(() => { try { controller.abort(); } catch (_) { /* settled */ } }, CHAT_REQUEST_TIMEOUT_MS)
            : null;

        this.setLoadingUi(true);
        this.showTypingIndicator();
        // Staged waiting: after CHAT_STAGED_WAITING_MS the bare dots get an
        // honest "still thinking" label (seq-gated; cleared in finally).
        const stagedMs = (typeof this._stagedWaitingMs === 'number' && this._stagedWaitingMs >= 0)
            ? this._stagedWaitingMs : CHAT_STAGED_WAITING_MS;
        const stagedId = setTimeout(() => {
            if (seq === this._requestSeq) this.showStagedWaitingText();
        }, stagedMs);

        try {
            // Brief pause so the typing indicator paints before the reply.
            await new Promise(resolve => setTimeout(resolve, 120));
            const response = await this.getResponse(message, controller ? controller.signal : undefined);
            if (seq !== this._requestSeq || generation !== (this._chatGeneration || 0)) return;
            if (this._stopRequested) {
                this.addMessage(this.getStoppedResponse(), 'bot', 'notice');
            } else {
                const hasText = (typeof response === 'string' && response.trim());
                const text = hasText ? response : this.getAiUnavailableResponse('empty');
                const source = hasText
                    ? (CHAT_SOURCE_LABELS[this._lastResponseSource] ? this._lastResponseSource : 'offline')
                    : 'unavailable';
                this.addMessage(text, 'bot', source, message);
            }
        } catch (err) {
            if (seq !== this._requestSeq || generation !== (this._chatGeneration || 0)) return;
            if (err && err.name === 'AbortError') {
                this.addMessage(
                    this._stopRequested ? this.getStoppedResponse() : this.getAiUnavailableResponse('timeout'),
                    'bot',
                    this._stopRequested ? 'notice' : 'unavailable',
                    message
                );
            } else {
                console.error('Chatbot response failed:', err);
                this.addMessage('Sorry, something went wrong. Please try again.', 'bot', 'unavailable', message);
            }
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            if (stagedId) clearTimeout(stagedId);
            // Only the current request owns the typing indicator / loading
            // state — a stale finish must not hide a newer request's typing.
            if (seq === this._requestSeq) {
                this.hideTypingIndicator();
                this.isLoading = false;
                this.abortController = null;
                this._stopRequested = false;
                this._loadingNoticeShown = false;
                this.setLoadingUi(false);
                // Refocus the input only when focus is already in the chat
                // compose area (or was dropped to <body> when Stop hid) —
                // never yank focus from a link/button the user moved to.
                const active = (typeof document !== 'undefined') ? document.activeElement : null;
                const focusStaysInCompose = !active || active === document.body
                    || active === this.input || active === this.sendBtn || active === this.stopBtn;
                if (focusStaysInCompose && this.input && this.isOpen && typeof this.input.focus === 'function') {
                    try { this.input.focus(); } catch (_) { /* focus is best-effort */ }
                }
            }
        }
    }

    async getResponse(message, signal) {
        const lowerMessage = String(message || '').toLowerCase();

        // Classify the question first
        const questionType = this.classifyQuestion(message);

        // Handle greetings
        if (questionType === 'greeting') {
            return this._withSource('portal', this.getGreetingResponse());
        }

        // Check role-specific FAQ first (for website questions)
        if (questionType === 'website') {
            const roleFAQ = this.faqDatabases[this.userRole] || this.faqDatabases.guest;
            for (const [key, faq] of Object.entries(roleFAQ)) {
                if (faq.keywords.some(keyword => lowerMessage.includes(keyword))) {
                    return this._withSource('portal', faq.answer);
                }
            }

            // Check common FAQ
            const commonFAQ = this.getCommonFAQ();
            for (const [key, faq] of Object.entries(commonFAQ)) {
                if (faq.keywords.some(keyword => lowerMessage.includes(keyword))) {
                    return this._withSource('portal', faq.answer);
                }
            }
        }

        // Try API call if available (works for both authenticated and guest users)
        try {
            const token = this.getAccessToken();
            const headers = {
                'Content-Type': 'application/json'
            };

            // Only add authorization header if token exists (never delete auth state here)
            if (typeof token === 'string' && token.trim().length > 0) {
                headers['Authorization'] = `Bearer ${token}`;
            }

            // Build context string safely (role/page/question type + bounded
            // recent turns; server caps context at 1000 chars).
            const userRole = this.userRole || 'guest';
            const pageContext = this.pageContext || 'general';
            const baseContext = `User role: ${userRole}, Page context: ${pageContext}, Question type: ${questionType}`;
            const contextStr = this.buildConversationContext(baseContext, message);

            // APP.API_URL (main.js) already ends with '/api': '/api' in prod
            // (single-origin) or 'http://localhost:5000/api' in split-dev.
            // Fall back to same-origin '/api' when APP is absent (e.g. tests
            // loading this file without main.js), so the URL is unchanged.
            // An origin-only base ('http://localhost:5000') gets '/api' added.
            const rawApiBase = (typeof window !== 'undefined' && window.APP && window.APP.API_URL) || '/api';
            const apiBase = String(rawApiBase).replace(/\/+$/, '');
            const apiPrefix = apiBase.endsWith('/api') ? apiBase : `${apiBase}/api`;

            const response = await fetch(`${apiPrefix}/ai/chat`, {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({
                    message: String(message).slice(0, CHAT_MAX_MESSAGE_LENGTH),
                    context: contextStr,
                    systemPrompt: this.getSystemPrompt(questionType).slice(0, CHAT_CONTEXT_LIMIT)
                }),
                ...(signal ? { signal } : {})
            });

            const data = await response.json().catch(() => null);

            if (response.ok) {
                if (data && data.success === false) {
                    console.warn('AI API returned success:false', { code: data.code, message: data.message });
                    return this._withSource('unavailable', this.getAiUnavailableResponse(data.code === 'AI_PROVIDER_UNAVAILABLE' ? 'unavailable' : 'failed'));
                }
                // Contract: { success, response, data:{ content } }. Accept any
                // of the text fields; an empty/missing one falls through to the
                // local fallback below instead of rendering a blank bubble.
                const aiText = data
                    ? (data.response != null ? data.response
                        : (data.data && data.data.content != null ? data.data.content
                            : (data.content != null ? data.content : null)))
                    : null;
                if (typeof aiText === 'string' && aiText.trim()) {
                    const processed = this.postProcessAiResponse(aiText, questionType);
                    const rendered = this.renderSafeMarkdown(typeof processed === 'string' ? processed : String(processed));
                    return rendered.trim()
                        ? this._withSource('ai', rendered)
                        : this._withSource('unavailable', this.getAiUnavailableResponse('empty'));
                }
                console.warn('AI API missing/empty response text, using local fallback', data && data.success);
            } else if (response.status === 503 || (data && data.code === 'AI_PROVIDER_UNAVAILABLE')) {
                // No provider configured, or every provider failed (server 503).
                return this._withSource('unavailable', this.getAiUnavailableResponse('unavailable'));
            } else if (response.status === 429) {
                return this._withSource('unavailable', this.getAiUnavailableResponse('rate-limit'));
            } else if (response.status === 401) {
                return this._withSource('unavailable', this.getAiUnavailableResponse('session'));
            } else if (response.status === 400) {
                return this._withSource('unavailable', this.getAiUnavailableResponse('invalid'));
            } else {
                console.warn('AI API returned error:', response.status, data && data.message);
                return this._withSource('unavailable', this.getAiUnavailableResponse('failed'));
            }
        } catch (error) {
            // Stop/timeout aborts are handled by sendMessage (stopped vs timeout
            // wording, typing-indicator/loading reset there).
            if (error && error.name === 'AbortError') throw error;
            console.log('AI API not available, using smart classification:', error && error.message);
            return this._withSource('unavailable', this.getAiUnavailableResponse('network'));
        }

        // Intelligent fallback based on question type (local, no AI used)
        switch (questionType) {
            case 'math':
                return this._withSource('offline', this.getMathResponse(message));
            case 'general':
                return this._withSource('offline', this.getGeneralResponse(message));
            case 'website':
            default:
                return this._withSource('offline', this.getSmartFallback(message));
        }
    }

    isGreeting(message) {
        const greetings = ['hi', 'hello', 'hey', 'good morning', 'good afternoon', 'good evening', 'howdy', 'hola', 'namaste'];
        // Whole words only: a plain substring test made "hi" match machine, which,
        // this and history, so "what is machine learning" got a canned "Hello!"
        // instead of an answer.
        const text = String(message || '').toLowerCase();
        return greetings.some(g => new RegExp(`(^|[^a-z])${g}([^a-z]|$)`).test(text));
    }

    /**
     * Classify question type
     * @param {string} message - User's question
     * @returns {string} - Type: 'math', 'website', 'general', 'greeting'
     */
    classifyQuestion(message) {
        // Tolerate null/non-string callers instead of throwing on .toLowerCase();
        // sendMessage() already guarantees a trimmed string, this is defence
        // in depth for direct getResponse() calls.
        const safeMessage = (message == null) ? '' : String(message);
        const lowerMessage = safeMessage.toLowerCase();
        
        // Math patterns - includes arithmetic and academic math concepts
        const mathPatterns = [
            /what('?s|\s+is)?\s+\d+\s*[\+\-\*\/\^]\s*\d+/i,
            /calculate/i,
            /solve.*\d+/i,
            /\d+\s*[\+\-\*\/\^]\s*\d+/,
            /(square|cube) (of|root)/i,
            /factorial/i,
            // Academic math patterns
            /integra(te|tion|l)/i,
            /derivat(ive|ion|e)/i,
            /differenti(ate|ation|al)/i,
            /trigonometr(y|ic)/i,
            /algebra(ic)?/i,
            /equat(ion|e)/i,
            /formula/i,
            /theorem/i,
            /logarithm/i,
            /exponent(ial)?/i,
            /polynomial/i,
            /matrix|matrices/i,
            /vector/i,
            /calculus/i,
            /geometry/i,
            /probability/i,
            /statistics/i,
            /limit/i,
            /series/i,
            /sequence/i,
            /function/i,
            /graph.*(equation|function|curve)/i,
            /quadratic/i,
            /linear/i,
            /simultaneous/i,
            /binomial/i,
            /permutation|combination/i,
            // Whole words: unanchored, "sec" matched section/second and "tan" matched
            // instance, sending ordinary website questions to the maths solver.
            /\b(sin|cos|tan|cosec|sec|cot)\b/i,
            /arithmetic|geometric/i
        ];
        
        // Website feature patterns (from existing FAQ keywords)
        const websitePatterns = [
            /attendance|marks|grades|notes|assignment|timetable|exam|admit card/i,
            /hostel|mess|forum|event|club|fee|dashboard/i,
            /register|login|password|account/i
        ];
        
        // Check patterns
        if (mathPatterns.some(pattern => pattern.test(safeMessage))) {
            return 'math';
        }

        if (websitePatterns.some(pattern => pattern.test(safeMessage))) {
            return 'website';
        }
        
        if (this.isGreeting(lowerMessage)) {
            return 'greeting';
        }
        
        return 'general';
    }

    getSystemPrompt(questionType) {
        const basePrompt = `You are ITERasn hub's assistant.
Be accurate, direct, and useful.
Avoid filler, long intros, repeated disclaimers, and unnecessary formatting.
If the answer is uncertain, say so briefly.`;

        if (questionType === 'general') {
            return `${basePrompt}
For general questions:
- Answer in 1 to 3 short sentences or up to 3 short bullet points.
- Lead with the answer, not a preface.
- Keep it precise and easy to scan.
- Do not over-explain unless the user asks for detail.`;
        }

        if (questionType === 'website') {
            return `${basePrompt}
For ITERasn hub website questions:
- Give the direct action first.
- Mention only the most relevant page or feature.
- Keep the reply short unless steps are necessary.`;
        }

        if (questionType === 'math') {
            return `${basePrompt}
For math or study questions:
- Be clear and compact by default.
- Show steps only when needed for correctness or understanding.
- Prefer short worked answers over long theory dumps.`;
        }

        return basePrompt;
    }

    postProcessAiResponse(response, questionType) {
        if (typeof response !== 'string') {
            return response;
        }

        const cleaned = response.trim();
        if (questionType !== 'general') {
            return cleaned;
        }

        const normalized = cleaned.replace(/\n{3,}/g, '\n\n');
        const paragraphs = normalized
            .split(/\n\s*\n/)
            .map(part => part.trim())
            .filter(Boolean);

        if (paragraphs.length <= 2 && normalized.length <= 420) {
            return normalized;
        }

        return paragraphs.slice(0, 2).join('\n\n');
    }

    /**
     * Render the small markdown subset AI replies actually use, safely.
     * Safety invariant: raw model text is HTML-escaped FIRST; code (fenced and
     * inline) is lifted out before escaping and re-inserted escaped, so markup
     * inside code can never format or inject. Links are allow-listed
     * (http(s)://, /path, #anchor) — javascript:/data:/protocol-relative URLs
     * stay literal text. Only ever applied to AI text, never to the trusted
     * internal FAQ/HTML strings, which addMessage() renders as before.
     */
    renderSafeMarkdown(rawText) {
        if (rawText == null) return '';
        let text = String(rawText).replace(/\r\n?/g, '\n').replace(/[\u0000\u0001]/g, '');

        const codeBlocks = [];
        text = text.replace(/```[^\n`]*\n([\s\S]*?)(?:```|$)/g, (match, code) => {
            codeBlocks.push(String(code).replace(/\n$/, ''));
            return `\u0000${codeBlocks.length - 1}\u0000`;
        });

        const inlineCodes = [];
        text = text.replace(/`([^`\n]+)`/g, (match, code) => {
            inlineCodes.push(code);
            return `\u0001${inlineCodes.length - 1}\u0001`;
        });

        let html = esc(text);

        // Headings -> strong, leading "-"/"*"/"•" lines -> bullet character.
        // Newlines are preserved by .chat-message { white-space: pre-line }.
        html = html.split('\n').map(line => {
            const heading = line.match(/^#{1,3}\s+(.*)$/);
            if (heading) return `<strong>${heading[1]}</strong>`;
            const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
            if (bullet) return `• ${bullet[1]}`;
            return line;
        }).join('\n');

        html = html
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
            .replace(/\b_([^_\n]+)_\b/g, '<em>$1</em>');

        // One level of balanced parens in the URL (e.g. /wiki/Foo_(bar)) —
        // a plain [^)\s]+ stops at the first ")", truncating such URLs.
        html = html.replace(/\[([^\]]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, (match, label, url) => {
            // `url` comes from already-escaped text: no raw quotes/brackets can
            // break out of the href attribute. Validate the scheme anyway.
            if (/&quot;|&#39;|&lt;|&gt;/i.test(url)) return match;
            const rawUrl = url.replace(/&amp;/g, '&');
            // Backslash rejection: browsers treat "\" as "/" for special schemes,
            // so "/\evil.example" and "/\/evil.example" are protocol-relative
            // bypasses of the internal-link allow-list (deep-ai-safety F9).
            if (/\\/.test(rawUrl)) return match;
            const isExternal = /^https?:\/\//i.test(rawUrl);
            const isInternal = /^\/(?![\/\\])/.test(rawUrl) || /^#[A-Za-z]/.test(rawUrl);
            if (!isExternal && !isInternal) return match;
            return isExternal
                ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
                : `<a href="${url}">${label}</a>`;
        });

        html = html
            .replace(/\u0001(\d+)\u0001/g, (match, index) => `<code>${esc(inlineCodes[Number(index)] || '')}</code>`)
            .replace(/\u0000(\d+)\u0000/g, (match, index) => `<pre><code>${esc(codeBlocks[Number(index)] || '')}</code></pre>`);

        return html;
    }

    /**
     * Attempt to solve simple math
     * @param {string} message - Math question
     * @returns {string|null} - Answer or null if can't solve
     */
    solveMath(message) {
        try {
            // Extract mathematical expression
            const match = message.match(/(\d+(?:\.\d+)?)\s*([\+\-\*\/\^])\s*(\d+(?:\.\d+)?)/);
            if (!match) return null;
            
            const [, num1, operator, num2] = match;
            const a = parseFloat(num1);
            const b = parseFloat(num2);
            
            let result;
            switch (operator) {
                case '+': result = a + b; break;
                case '-': result = a - b; break;
                case '*': result = a * b; break;
                case '/': 
                    if (b === 0) return ' Cannot divide by zero!';
                    result = a / b; 
                    break;
                case '^': result = Math.pow(a, b); break;
                default: return null;
            }

            if (!Number.isFinite(result)) return null;

            return ` <strong>${a} ${operator} ${b} = ${result}</strong>`;
        } catch (error) {
            return null;
        }
    }

    /**
     * Get role-appropriate forum and notes links
     * SECURITY: Unauthenticated users get redirected to login page
     */
    getRoleLinks() {
        // SECURITY: If not authenticated, always return login page links
        if (!this.isAuthenticated()) {
            return {
                forum: '/login.html',
                notes: '/login.html',
                pyqs: '/login.html'
            };
        }
        
        const links = {
            student: {
                forum: '/dashboard/student-forum.html',
                notes: '/dashboard/student-notes.html',
                pyqs: '/dashboard/student-notes.html?type=pyqs'
            },
            teacher: {
                forum: '/dashboard/teacher.html',
                notes: '/dashboard/teacher-notes.html',
                pyqs: '/dashboard/teacher-notes.html'
            },
            admin: {
                forum: '/dashboard/admin-announcements.html',
                notes: '/dashboard/admin.html',
                pyqs: '/dashboard/admin.html'
            },
            guest: {
                forum: '/login.html',
                notes: '/login.html',
                pyqs: '/login.html'
            }
        };
        return links[this.userRole] || links.guest;
    }

    /**
     * Get response for mathematical questions
     */
    getMathResponse(message) {
        const solution = this.solveMath(message);
        const links = this.getRoleLinks();
        
        if (solution) {
            return `${solution}\n\n <strong>Need help with complex math?</strong>\n• <a href="${links.forum}" class="nav-suggestion"> Ask in Forum</a>\n• <a href="${links.notes}" class="nav-suggestion"> Check Study Materials</a>\n• Contact your faculty for detailed explanations`;
        }
        
        // Check if it's an advanced/academic math question
        const academicPatterns = /integra|derivat|differenti|calculus|trigonometr|equation|theorem|logarithm|polynomial|matrix|vector|geometry|probability|statistics|algebra|quadratic|linear|binomial|permutation|combination|sin|cos|tan|limit|series|sequence|function/i;
        
        if (academicPatterns.test(message)) {
            return this.getAcademicMathResponse(message, links);
        }
        
        return ` <strong>Math Question Detected</strong>\n\nI can help with simple calculations like:\n• Basic arithmetic (2+2, 10*5)\n• Division and powers\n\nFor complex problems, I need the AI service to provide detailed solutions.\n\n<strong>What you can do:</strong>\n• <a href="${links.forum}" class="nav-suggestion"> Post in Forum</a> for peer/faculty help\n• <a href="${links.pyqs}" class="nav-suggestion"> Check PYQs</a> for similar problems\n• Specify the subject (Physics, Chemistry, etc.) for better help`;
    }

    /**
     * Get response for academic math questions (calculus, algebra, etc.)
     */
    getAcademicMathResponse(message, links) {
        const lowerMessage = message.toLowerCase();
        
        // Specific responses for common academic math topics
        if (/integra(te|tion|l)/i.test(message)) {
            // Check for common integration patterns
            if (/n\s*(square|²|squared|\^2)/i.test(message) || /n\^2/i.test(message)) {
                return ` <strong>Integration of n²</strong>\n\n<strong>Formula:</strong>\n∫n² dn = <strong>n³/3 + C</strong>\n\n<strong>Using the power rule:</strong>\n∫xⁿ dx = xⁿ⁺¹/(n+1) + C\n\nSo: ∫n² dn = n²⁺¹/(2+1) = n³/3 + C\n\n<strong>Where C is the constant of integration.</strong>\n\n <strong>Need more help?</strong>\n• <a href="${links.notes}" class="nav-suggestion"> Study Materials</a>\n• <a href="${links.forum}" class="nav-suggestion"> Ask in Forum</a>`;
            }
            if (/x\s*(square|²|squared|\^2)/i.test(message) || /x\^2/i.test(message)) {
                return ` <strong>Integration of x²</strong>\n\n<strong>Formula:</strong>\n∫x² dx = <strong>x³/3 + C</strong>\n\n<strong>Using the power rule:</strong>\n∫xⁿ dx = xⁿ⁺¹/(n+1) + C\n\nSo: ∫x² dx = x²⁺¹/(2+1) = x³/3 + C\n\n<strong>Where C is the constant of integration.</strong>\n\n <strong>Need more help?</strong>\n• <a href="${links.notes}" class="nav-suggestion"> Study Materials</a>\n• <a href="${links.forum}" class="nav-suggestion"> Ask in Forum</a>`;
            }
            return ` <strong>Integration Help</strong>\n\n<strong>Common Integration Formulas:</strong>\n• ∫xⁿ dx = xⁿ⁺¹/(n+1) + C (Power Rule)\n• ∫sin(x) dx = -cos(x) + C\n• ∫cos(x) dx = sin(x) + C\n• ∫eˣ dx = eˣ + C\n• ∫1/x dx = ln|x| + C\n\n<strong>Share your specific problem</strong> and I'll try to help you step by step!\n\n <strong>Resources:</strong>\n• <a href="${links.notes}" class="nav-suggestion"> Study Materials</a>\n• <a href="${links.pyqs}" class="nav-suggestion"> Previous Year Questions</a>\n• <a href="${links.forum}" class="nav-suggestion"> Ask in Forum</a>`;
        }
        
        if (/derivat(ive|ion|e)|differenti(ate|ation|al)/i.test(message)) {
            if (/n\s*(square|²|squared|\^2)/i.test(message) || /n\^2/i.test(message)) {
                return ` <strong>Derivative of n²</strong>\n\n<strong>Formula:</strong>\nd/dn(n²) = <strong>2n</strong>\n\n<strong>Using the power rule:</strong>\nd/dx(xⁿ) = n·xⁿ⁻¹\n\nSo: d/dn(n²) = 2·n²⁻¹ = 2n\n\n <strong>Need more help?</strong>\n• <a href="${links.notes}" class="nav-suggestion"> Study Materials</a>\n• <a href="${links.forum}" class="nav-suggestion"> Ask in Forum</a>`;
            }
            return ` <strong>Differentiation Help</strong>\n\n<strong>Common Derivative Formulas:</strong>\n• d/dx(xⁿ) = n·xⁿ⁻¹ (Power Rule)\n• d/dx(sin x) = cos x\n• d/dx(cos x) = -sin x\n• d/dx(eˣ) = eˣ\n• d/dx(ln x) = 1/x\n\n<strong>Share your specific problem</strong> and I'll help you solve it!\n\n <strong>Resources:</strong>\n• <a href="${links.notes}" class="nav-suggestion"> Study Materials</a>\n• <a href="${links.forum}" class="nav-suggestion"> Ask in Forum</a>`;
        }
        
        // Generic academic math response
        return ` <strong>Academic Math Question</strong>\n\nI've detected a math-related question. While I can handle basic calculations directly, for advanced topics like calculus, algebra, and trigonometry, I can guide you to helpful resources.\n\n<strong>How to get help:</strong>\n• Type out your specific problem for step-by-step guidance\n• Include the formula or equation you're working with\n• Mention if it's from a specific chapter or topic\n\n <strong>Resources:</strong>\n• <a href="${links.notes}" class="nav-suggestion"> Study Materials</a> - Reference notes\n• <a href="${links.pyqs}" class="nav-suggestion"> PYQs</a> - Similar solved problems\n• <a href="${links.forum}" class="nav-suggestion"> Forum</a> - Ask peers & faculty\n\n <strong>Tip:</strong> Try asking "integrate x squared" or "derivative of sin x" for specific formulas!`;
    }

    /**
     * Get response for general questions
     */
    getGeneralResponse(message) {
        const links = this.getRoleLinks();
        return `I can answer ITERasn hub and portal questions directly.\n\nFor broader general questions, please try again when AI is available or use <a href="${links.forum}" class="nav-suggestion"> Forum</a> for help.`;
    }

    // Friendly, specific failure wording. `reason` is an internal kind
    // ('unavailable' | 'timeout' | 'rate-limit' | 'session' | 'network' |
    // 'empty' | 'invalid' | 'failed'); unknown/free-text reasons (e.g. a raw
    // server message naming env vars) are NEVER echoed to the user.
    getAiUnavailableResponse(reason = 'unavailable') {
        const links = this.getRoleLinks();
        const details = {
            timeout: 'That took too long and was cancelled. Please try again — shorter questions usually respond faster.',
            'rate-limit': 'Too many chat requests just now. Please wait a moment (signing in also raises your limit) and try again.',
            session: 'Your sign-in session looks expired for AI requests. Portal help below still works — sign in again for AI answers.',
            network: "I couldn't reach the AI service from this page. Check your connection and try again; portal questions still work below.",
            empty: "The AI returned an empty reply, so I haven't shown a blank answer. Please try again.",
            invalid: 'That message could not be sent. Please shorten it a little and try again.',
            failed: 'The AI request failed this time. Please try again in a little while.'
        };
        const detail = details[reason]
            || "AI isn't available right now — the AI provider may not be configured, or all providers failed to respond. Please try again later; portal help below still works.";

        // A session/401 failure gets a labelled sign-in link — the generic
        // Forum link points at a dashboard page that bounces a signed-out
        // user to login anyway, with a misleading label.
        if (reason === 'session') {
            return ` <strong>The AI assistant is taking a short break.</strong>\n\n${detail}\n\nPlease <a href="/login.html" class="nav-suggestion">sign in again</a> for AI answers, or ask me portal-specific questions here.`;
        }

        return ` <strong>The AI assistant is taking a short break.</strong>\n\n${detail}\n\nIn the meantime, you can use <a href="${links.forum}" class="nav-suggestion"> Forum</a> or ask me portal-specific questions here.`;
    }

    getGreetingResponse() {
        const responses = {
            student: [
                "Hello! How can I help you today? Ask about attendance, marks, notes, or let me help solve a question!",
                "Hi there! Ready to assist with your studies. What do you need help with?",
                "Hey! What would you like to know about?"
            ],
            teacher: [
                "Hello! How can I assist you today? Ask about attendance, marks, assignments, or student management!",
                "Hi there! Ready to help with your teaching tasks. What do you need?",
                "Hey! What would you like to do today?"
            ],
            admin: [
                "Hello! How can I help with system administration? Ask about users, approvals, or analytics!",
                "Hi there! Ready to assist with admin tasks. What do you need?",
                "Hey! What system task can I help with?"
            ],
            guest: [
                "Hello! Welcome to ITERasn hub. I can tell you about ITER, our features, or help you register!",
                "Hi there! Looking to learn about ITER or need help with registration?",
                "Hey! How can I help you explore ITERasn hub today?"
            ]
        };

        const roleResponses = responses[this.userRole] || responses.guest;
        return roleResponses[Math.floor(Math.random() * roleResponses.length)];
    }

    getSmartFallback(message) {
        // Using data attributes for security instead of inline onclick
        const fallbacks = {
            student: `I understand you're asking about "${this.escapeHtml(message)}".\n\n<strong>Here's what might help:</strong>\n\n<div class="faq-category">\n    <div class="faq-item" role="button" tabindex="0" data-query="attendance">Attendance &amp; Marks</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="study notes">Study Materials</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="help solve">Solve Questions</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="forum">Ask in Forum</div>\n</div>\n\nOr visit <a href="/dashboard/student-forum.html" class="nav-suggestion">Forum</a> to ask your question!`,
            
            teacher: `I understand you're asking about "${this.escapeHtml(message)}".\n\n<strong>Here's what might help:</strong>\n\n<div class="faq-category">\n    <div class="faq-item" role="button" tabindex="0" data-query="mark attendance">Mark Attendance</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="upload marks">Upload Marks</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="assignments">Manage Assignments</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="my students">View Students</div>\n</div>\n\nNeed more help? Contact admin office!`,
            
            admin: `I understand you're asking about "${this.escapeHtml(message)}".\n\n<strong>Here's what might help:</strong>\n\n<div class="faq-category">\n    <div class="faq-item" role="button" tabindex="0" data-query="manage users">User Management</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="pending approvals">Approvals</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="analytics">View Analytics</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="settings">System Settings</div>\n</div>\n\nFor technical issues, contact IT department!`,
            
            guest: `Thanks for asking about "${this.escapeHtml(message)}"!\n\n<strong>Here's what I can help with:</strong>\n\n<div class="faq-category">\n    <div class="faq-item" role="button" tabindex="0" data-query="about iter">About ITER</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="features">ITERasn hub Features</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="register">How to Register</div>\n    <div class="faq-item" role="button" tabindex="0" data-query="contact">Contact Us</div>\n</div>\n\n<a href="/login.html" class="nav-suggestion">Login</a> or <a href="/register.html" class="nav-suggestion">Register</a> to access more features!`
        };

        return fallbacks[this.userRole] || fallbacks.guest;
    }

    /**
     * Escape HTML to prevent XSS
     */
    escapeHtml(text) {
        // Same escaping as module-level esc(); also escapes quotes (safe in
        // attribute contexts) and tolerates null/non-string input.
        return esc(text == null ? '' : String(text));
    }
}

// Escape HTML to prevent XSS (used for all dynamic/server/user content)
function esc(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Initialize chatbot when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    window.chatbot = new Chatbot();
});

// Export for module use
if (typeof module !== 'undefined' && module.exports) {
    module.exports = Chatbot;
}
